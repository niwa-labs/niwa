/** The sessions of the host and the transcript of one of them. */

import { EntityLink, PageLink, useAction, useCall, useViewer, useHost, type PageProps, type Wire } from "@niwa-labs/cockpit-sdk";
import {
  FileRef,
  Alert,
  ChatMessage,
  ChatComposer,
  ChatStatus,
  ChatReasoning,
  ChatViewport,
  PageSection,
  StateRing,
  ToolCall,
  formatAgo,
  type WorkState,
} from "@niwa-labs/ui-kit";

import { useEffect, useMemo, useRef, useState } from "react";
import type { HomeTileProps } from "@niwa-labs/cockpit-sdk";
import type { z } from "zod";
import type { sessionResume, sessionSend } from "../actions.ts";
import { sessionInterrupt, sessionGet, sessionList, sessionRead, type SessionEntry, type SessionRecord, type UsageTotals } from "../contracts.ts";
import { SessionSandboxBadge } from "@niwa-labs/cockpit-sdk";
import { itemsOf, type TranscriptItem } from "./transcript.ts";

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(count);
}

function formatCostUsd(costUsd: number): string {
  if (costUsd <= 0) return "$0";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

function formatSessionUsage(usage: UsageTotals): { label: string; title: string } {
  const total = usage.total ?? 0;
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  const cachedRead = usage.cachedRead ?? 0;
  const thought = usage.thought ?? 0;
  const costUsd = usage.costUsd ?? 0;
  const parts = [`${formatTokens(total)} ток.`];
  if (costUsd > 0) parts.push(formatCostUsd(costUsd));
  const detail = [`вход ${formatTokens(input)}`, `выход ${formatTokens(output)}`];
  if (cachedRead > 0) detail.push(`кэш ${formatTokens(cachedRead)}`);
  if (thought > 0) detail.push(`мысли ${formatTokens(thought)}`);
  if (costUsd > 0) detail.push(formatCostUsd(costUsd));
  return { label: parts.join(" · "), title: detail.join(" · ") };
}

const RING: Readonly<Record<SessionEntry["state"], WorkState>> = { running: "running", idle: "waiting", ended: "done", unknown: "pending" };
const SESSION_STATE_LABEL: Readonly<Record<SessionEntry["state"], string>> = {
  running: "Идёт ход",
  idle: "Между ходами",
  ended: "Завершена",
  unknown: "Состояние неизвестно",
};

function SessionRow({ entry }: { entry: SessionEntry }) {
  const session = entry.id ?? entry.ref;
  const title = entry.title?.trim() || entry.model || entry.ref;
  return (
    <li data-slot="session-row" data-state={entry.state} className="flex min-w-0 flex-col gap-1 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <StateRing state={RING[entry.state]} label={SESSION_STATE_LABEL[entry.state]} aria-hidden="true" />
        <PageLink to={`/sessions/${encodeURIComponent(session)}`} className="min-w-0 wrap-anywhere text-sm font-semibold hover:underline focus-visible:underline">
          {title}
          {title !== session && <span className="sr-only"> · {session}</span>}
        </PageLink>
      </div>
      <div data-slot="session-meta" className="flex min-w-0 flex-wrap items-center gap-2 pl-4 text-xs text-muted-foreground">
        <span>{SESSION_STATE_LABEL[entry.state]}</span>
        {entry.id && <EntityLink entity={{ kind: "session", id: entry.id }} short />}
        {entry.run && <EntityLink entity={{ kind: "run", id: entry.run }} short />}
        {entry.model && entry.model !== title && <span className="min-w-0 wrap-anywhere">{entry.model}</span>}
        {entry.effort && <span data-slot="session-effort">Усилие: {entry.effort}</span>}
        {(() => {
          const broken = entry.mcpServers?.filter((m) => m.status === "failed" || m.status === "needs-auth") ?? [];
          if (broken.length === 0) return null;
          return (
            <span
              data-slot="session-mcp-alert"
              className="text-destructive"
              title={broken.map((m) => `${m.server}: ${m.error ?? m.reason ?? m.status}`).join("\n")}
            >
              MCP: {broken.length} с ошибкой
            </span>
          );
        })()}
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
      {entry.id && <div className="pl-4 empty:hidden"><SessionSandboxBadge session={entry.ref} /></div>}
      {entry.cwd && <div className="min-w-0 pl-4 text-xs"><FileRef path={entry.cwd} /></div>}
    </li>
  );
}

export function SessionsTile({ project, reportProjects }: HomeTileProps) {
  const sessions = useCall(sessionList, { managedOnly: true, limit: 500 }, { refreshOn: { types: ["session.*"] } });
  const dirs = useMemo(() => [...new Set(sessions.data?.sessions.flatMap(s => s.cwd ? [s.cwd] : []))], [sessions.data]);
  useEffect(() => reportProjects?.(dirs), [dirs, reportProjects]);
  const independent = sessions.data?.sessions.filter(s => !s.run && (!project || s.cwd === project));
  const rows = independent?.toSorted((a, b) => Number(b.state === "running") - Number(a.state === "running")).slice(0, 6);
  return <PageSection title="Самостоятельные сессии">
    {sessions.error ? <p role="alert">{sessions.error.message}</p> : !rows ? <p>Загружаю…</p> : rows.length ? <ul>{rows.map(s => <SessionRow key={s.ref} entry={s} />)}</ul> : <p>Нет сессий вне запусков.</p>}
    <PageLink to="/sessions">Все сессии →</PageLink></PageSection>;
}

export function SessionsPage() {
  const [source, setSource] = useState<"managed" | "all">("managed");
  return (
    <>
      <div className="desk-tools" role="group" aria-label="Источник сессий">
        <button type="button" className={source === "managed" ? "desk-primary" : undefined} aria-pressed={source === "managed"} onClick={() => setSource("managed")}>
          Сессии Niwa
        </button>
        <button type="button" className={source === "all" ? "desk-primary" : undefined} aria-pressed={source === "all"} onClick={() => setSource("all")}>
          Вся история с диска
        </button>
      </div>
      <SessionResults key={source} managedOnly={source === "managed"} />
    </>
  );
}

function SessionResults({ managedOnly }: { managedOnly: boolean }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const sessions = useCall(sessionList, { managedOnly, limit: 100, ...(cursor && { cursor }) }, { refreshOn: { types: ["session.*"] } });
  const nextCursor = sessions.data?.nextCursor;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {sessions.data?.unreadable?.map(h => <p role="status" key={h.harness}>{h.harness} · {h.reason}</p>)}
      {sessions.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">{managedOnly ? "Загружаю сессии…" : "Читаю историю с диска…"}</p>
      ) : sessions.isError ? (
        <p role="alert" className="text-sm text-destructive">Не удалось прочитать сессии: {sessions.error.message}</p>
      ) : sessions.data.sessions.length === 0 ? (
        <div className="desk-empty" data-slot="empty-sessions">
          <svg width="66" height="46" viewBox="0 0 66 46" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <rect x="8" y="4" width="50" height="38" rx="8" fill="var(--accent)" />
            <path d="M9 15h48 M15 10h1m4 0h1m4 0h1 M19 22l6 5-6 5m12 0h12" />
          </svg>
          <h2>Сессий пока нет.</h2>
          <p>{managedOnly ? "Здесь появятся диалоги с агентами, запущенные в Niwa." : "На диске пока нет доступной истории диалогов."}</p>
        </div>
      ) : (
        <>
          <ul data-slot="sessions" aria-label={managedOnly ? "Сессии Niwa" : "Вся история с диска"} className="m-0 list-none divide-y rounded-lg border bg-card px-3 text-card-foreground">
            {sessions.data.sessions.map((entry) => (
              <SessionRow key={entry.ref} entry={entry} />
            ))}
          </ul>
          {sessions.data.total > sessions.data.sessions.length ? (
            <p className="text-xs text-muted-foreground">
              Показано {sessions.data.sessions.length} из {sessions.data.total} сессий.
            </p>
          ) : null}
        </>
      )}
      {(cursor || nextCursor) && (
        <nav className="desk-tools" aria-label="Страницы списка сессий">
          {cursor && <button type="button" onClick={() => setCursors(c => c.slice(0, -1))}>← Предыдущие сессии</button>}
          {nextCursor && <button type="button" onClick={() => setCursors(c => [...c, nextCursor])}>Следующие сессии →</button>}
        </nav>
      )}
    </div>
  );
}

function shellCommand(name: string, input: unknown): string | undefined {
  if (!/^(bash|sh|shell|terminal|exec_command)$/i.test(name)) return undefined;
  const command = typeof input === "string" ? input
    : input && typeof input === "object" && "command" in input ? input.command
    : input && typeof input === "object" && "cmd" in input ? input.cmd : undefined;
  return typeof command === "string" ? command : undefined;
}

function runningToolTitle(name: string, input: unknown): string {
  const title = `Выполняется · ${name}`;
  const command = shellCommand(name, input);
  const program = typeof command === "string" ? /^\s*([\w./+-]+)(?:\s|$)/.exec(command)?.[1]?.split("/").at(-1) : undefined;
  return program && program !== name ? `${title} · ${program}` : title;
}

const targetLabels: Readonly<Record<string, string>> = {
  read: "Чтение файла", edit: "Изменение файлов", search: "Поиск", web: "Веб-запрос",
  plan: "План", subagent: "Поручение агенту", mcp: "Вызов MCP", other: "Параметры",
};

function ActiveTool({ item }: { item: Extract<TranscriptItem, { kind: "tool" }> }) {
  const fields = item.input && typeof item.input === "object" ? Object.entries(item.input) : [];
  const description = fields.find(([key]) => key === "description")?.[1];
  const command = shellCommand(item.category === "shell" ? "shell" : item.name, item.input)
    ?? (item.category === "shell" ? item.target : undefined);
  const steps = item.category === "plan" ? fields.find(([key]) => ["plan", "todos", "items"].includes(key))?.[1] : undefined;
  const checklist = Array.isArray(steps) ? steps.flatMap(step => {
    if (typeof step === "string") return [step];
    const title = step?.step ?? step?.content ?? step?.text;
    return typeof title === "string" ? [`${["completed", "done"].includes(step.status ?? step.state) ? "✓" : "•"} ${title}`] : [];
  }).join("\n") : undefined;
  const target = checklist || (item.paths?.length ? item.paths.join("\n") : item.target);
  const label = targetLabels[item.category ?? "other"] ?? "Параметры";
  const keys = fields.map(([key]) => key).filter(key => key !== "description");
  const fallback = keys.length ? keys.join(", ") : undefined;
  return (
    <div data-slot="active-tool" className="mt-1.5 min-w-0 space-y-1">
      {typeof description === "string" && description.trim() && <p className="text-sm wrap-anywhere text-foreground">{description}</p>}
      {command ? (
        <pre data-slot="active-command" aria-label="Текущая команда" className="max-h-32 overflow-auto rounded-md border bg-muted px-3 py-2 text-xs leading-relaxed text-foreground">
          <code className="block whitespace-pre-wrap wrap-anywhere font-mono">{command}</code>
        </pre>
      ) : (target || fallback) && (
        <div className="max-h-32 overflow-auto rounded-md border px-3 py-2 text-xs">
          <span className="mr-2 text-muted-foreground">{target ? label : "Параметры"}</span>
          <span className="whitespace-pre-wrap wrap-anywhere font-mono">{target ?? fallback}</span>
        </div>
      )}
    </div>
  );
}

function Item({ item, active }: { item: TranscriptItem; active: boolean }) {
  if (item.kind === "tool") {
    return (
      <div className="px-4 py-1">
        <ToolCall name={item.name} title={item.state === "running" ? runningToolTitle(item.name, item.input) : undefined} state={item.state} input={item.input} output={item.output} />
        {active && <ActiveTool item={item} />}
      </div>
    );
  }
  if (item.kind === "note" && item.collapsible) {
    return <ChatReasoning label={item.label} text={item.text} />;
  }
  if (item.kind === "note") {
    return (
      <div className="px-4 py-1 text-xs text-muted-foreground">
        <span className="font-medium">{item.label}</span>
        {item.text === "" ? null : <span className="ml-2 whitespace-pre-wrap">{item.text}</span>}
      </div>
    );
  }
  return <ChatMessage mine={item.role === "user"} author={item.role === "user" ? "Вы" : item.model ?? "Агент"} text={item.text} />;
}

export function SessionPage({ params }: PageProps<"/sessions/$sessionId">) {
  return <SessionTranscript key={params.sessionId} id={params.sessionId} />;
}

function SessionTranscript({ id }: { id: string }) {
  const viewer = useViewer();
  const host = useHost();
  const interrupt = useAction(sessionInterrupt);
  const [managed, setManaged] = useState(id);
  const [receipt, setReceipt] = useState("");
  const inspect = /^s-[0-9a-z-]+$/i.test(managed) && viewer.can("session.get");
  const read = useCall(sessionRead, { session: id, mode: "full", locators: "all", maxBytes: 65536, window: { limit: 200 } }, { refreshOn: { types: ["session.*"] } });
  const session = useCall(sessionGet, { id: managed }, {
    enabled: inspect,
    refreshOn: { types: ["session.turn-started", "session.turn-ended", "session.ended", "session.mcp-status"] },
  });
  const state = session.data?.state ?? "unknown";
  const running = state === "running";
  const resume = state === "ended" || state === "unknown";
  const canSend = !(inspect && session.isPending) && viewer.can(resume ? "session.resume" : "session.send");
  const canStop = running && viewer.can("session.interrupt");
  function refresh() {
    void read.refetch();
    if (inspect) void session.refetch();
  }
  async function send(text: string) {
    setReceipt("");
    // Keep host-only harness modules out of the browser. Type-check both wire inputs against the actions.
    if (resume) {
      const result = await host.call("session.resume", {
        session: managed, prompt: text,
      } satisfies z.input<typeof sessionResume.input>) as Wire<Pick<z.output<typeof sessionResume.output>, "session" | "receipt">>;
      if (result.session) setManaged(result.session);
      setReceipt(result.receipt?.status === "queued" ? "В очереди" : "Сессия продолжена");
    } else {
      const result = await host.call("session.send", {
        session: managed, message: text, ...(running ? { into: "turn" as const } : {}),
      } satisfies z.input<typeof sessionSend.input>) as Wire<Pick<z.output<typeof sessionSend.output>, "receipt">>;
      setReceipt(result.receipt.status === "queued" ? "В очереди" : "Отправлено");
    }
    refresh();
  }
  async function stop() {
    setReceipt("");
    const result = await interrupt.mutateAsync({ session: managed });
    refresh();
    if (!result.interrupted) throw new Error("Ход не прерван. Проверьте состояние сессии.");
    setReceipt("Ход прерван");
  }
  const earlier = useAction(sessionRead);
  const [historyError, setHistoryError] = useState("");
  const loading = useRef(false);
  const [history, setHistory] = useState<{ records: SessionRecord[]; hasEarlier: boolean }>();
  const tail = read.data;
  const [lastTail, setLastTail] = useState(tail);
  if (tail !== lastTail) {
    setLastTail(tail);
    const tailRecords = tail?.records ?? [];
    const lastTailRecords = lastTail?.records ?? [];
    const boundary = tailRecords[0]?.locator;
    const overlap = boundary && lastTailRecords.findIndex(record => record.locator === boundary);
    if (typeof overlap === "number" && overlap > 0) {
      setHistory({ records: [...(history?.records ?? []), ...lastTailRecords.slice(0, overlap)], hasEarlier: history?.hasEarlier ?? !!lastTail?.page?.hasEarlier });
    } else if (overlap === -1) {
      setHistory(undefined);
    }
  }
  const records = useMemo(() => [...(history?.records ?? []), ...(tail?.records ?? [])], [history, tail]);
  const items = useMemo(() => itemsOf(records), [records]);
  const last = items.at(-1);
  const activeKey = last?.kind === "tool" && last.state === "running" && session.data?.state === "running" ? last.key : undefined;
  const before = records[0]?.locator ?? tail?.page?.before;
  const canLoad = !!before && (history?.hasEarlier ?? tail?.page?.hasEarlier);
  async function loadEarlier() {
    if (!canLoad || !before || loading.current) return;
    loading.current = true;
    setHistoryError("");
    try {
      const page = await earlier.mutateAsync({ session: id, mode: "full", locators: "all", maxBytes: 65536, window: { limit: 200, before } });
      if (page.coverage?.status === "unavailable") throw new Error(page.coverage.reason);
      const pageRecords = page.records ?? [];
      setHistory(current => ({
        records: [...pageRecords, ...(current?.records ?? [])],
        hasEarlier: !!page.page?.hasEarlier && !!(page.page?.before ?? pageRecords[0]?.locator) && (page.page?.before ?? pageRecords[0]?.locator) !== before,
      }));
    } catch (error) {
      setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      loading.current = false;
    }
  }
  return (
    <div data-slot="session-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-w-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <PageLink to="/sessions" className="text-sm text-muted-foreground hover:underline">
          Сессии
        </PageLink>
        <span className="text-muted-foreground">/</span>
        <EntityLink entity={{ kind: "session", id }} />
        {session.data?.run && <EntityLink entity={{ kind: "run", id: session.data.run }} short />}
        {session.data?.effort && (
          <span data-slot="session-effort" className="shrink-0 text-xs text-muted-foreground">
            Усилие: {session.data.effort}
          </span>
        )}
        {session.data?.usage && (() => {
          const formatted = formatSessionUsage(session.data.usage);
          return (
            <span
              data-slot="session-usage"
              className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
              title={formatted.title}
            >
              {formatted.label}
            </span>
          );
        })()}
      </header>
      {(() => {
        const broken = session.data?.mcpServers?.filter((m) => m.status === "failed" || m.status === "needs-auth") ?? [];
        if (broken.length === 0) return null;
        return (
          <div role="alert" data-slot="session-mcp-alert" className="border-b bg-destructive/10 px-4 py-2 text-xs text-destructive">
            <strong>Проблемы MCP в сессии:</strong>{" "}
            {broken.map((m) => `${m.server} (${m.status}${m.error ? `: ${m.error}` : m.reason ? `: ${m.reason}` : ""})`).join(" · ")}
          </div>
        );
      })()}
      {read.data?.coverage && "reason" in read.data.coverage && read.data.coverage.reason && <p role="alert">{read.data.coverage.reason}</p>}
      {read.isPending ? (
        <p className="flex-1 p-4 text-sm text-muted-foreground">Загружаю диалог…</p>
      ) : read.isError ? (
        <p role="alert" className="flex-1 p-4 text-sm text-destructive">Не удалось прочитать диалог. {read.error.message}</p>
      ) : (
        <ChatViewport
          items={items}
          onReachStart={canLoad ? loadEarlier : undefined}
          onLoadEarlier={canLoad ? loadEarlier : undefined}
          loadingEarlier={earlier.isPending}
          preserveScrollAnchor={!!(history || tail?.page?.hasEarlier)}
          itemKey={(item) => item.key}
          renderItem={(item) => <Item item={item} active={item.key === activeKey} />}
          empty="В этой сессии пока нет сообщений."
        />
      )}
      {historyError && <Alert>Не удалось загрузить историю. {historyError}</Alert>}
      {running && <ChatStatus>Агент работает</ChatStatus>}
      {(canSend || canStop) && <ChatComposer
        placeholder={resume ? "Продолжить сессию" : running ? "Уточнить задачу в текущем ходе" : "Написать агенту"}
        sendLabel={resume ? "Продолжить сессию" : running ? "Направить в текущий ход" : "Отправить"}
        toolbar={receipt && <small role="status">{receipt}</small>}
        onSend={canSend ? send : undefined}
        onStop={canStop ? stop : undefined}
      />}
    </div>
  );
}
