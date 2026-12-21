/** Single session transcript & control screen (`sessions.session`, owns `"session"`). */

import {
  DiscussDraft,
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
  type ViewerSummary,
} from "@niwa-labs/ui";
import {
  Alert,
  Badge,
  Button,
  Card,
  ChatComposer,
  ChatMessage,
  ChatReasoning,
  ChatStatus,
  ChatViewport,
  CopyValue,
  StateRing,
  ToolCall,
} from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SessionEntry, SessionRecord } from "../contracts.ts";
import type { SessionGoal } from "./goal.ts";
import { GoalPanel, GoalSummaryBadge } from "./goal-panel.tsx";
import {
  SESSION_STATE_LABEL,
  SESSION_STATE_RING,
  formatSessionUsage,
  itemsOf,
  viewerCan,
  type TranscriptItem,
} from "./transcript.ts";

interface SessionReadResponse {
  readonly records?: readonly SessionRecord[];
  readonly coverage?: { readonly status: string; readonly reason?: string };
  readonly page?: {
    readonly hasEarlier: boolean;
    readonly before?: string;
    readonly hasLater?: boolean;
    readonly nextLocator?: string;
  };
}

interface SessionGetResponse extends Omit<SessionEntry, "id"> {
  readonly id: string;
  readonly goal?: SessionGoal | null;
}

export interface SessionDetailParams extends Record<string, unknown> {
  readonly id: string;
}

function shellCommand(name: string, input: unknown): string | undefined {
  if (!/^(bash|sh|shell|terminal|exec_command)$/i.test(name)) return undefined;
  const command =
    typeof input === "string"
      ? input
      : input && typeof input === "object" && "command" in input
        ? (input as { command?: unknown }).command
        : input && typeof input === "object" && "cmd" in input
          ? (input as { cmd?: unknown }).cmd
          : undefined;
  return typeof command === "string" ? command : undefined;
}

function runningToolTitle(name: string, input: unknown): string {
  const title = `Выполняется · ${name}`;
  const command = shellCommand(name, input);
  const program =
    typeof command === "string"
      ? /^\s*([\w./+-]+)(?:\s|$)/.exec(command)?.[1]?.split("/").at(-1)
      : undefined;
  return program && program !== name ? `${title} · ${program}` : title;
}

const TARGET_LABELS: Readonly<Record<string, string>> = {
  read: "Чтение файла",
  edit: "Изменение файлов",
  search: "Поиск",
  web: "Веб-запрос",
  plan: "План",
  subagent: "Поручение агенту",
  mcp: "Вызов MCP",
  other: "Параметры",
};

function ActiveTool({ item }: { item: Extract<TranscriptItem, { kind: "tool" }> }) {
  const fields = item.input && typeof item.input === "object" ? Object.entries(item.input) : [];
  const description = fields.find(([key]) => key === "description")?.[1];
  const command =
    shellCommand(item.category === "shell" ? "shell" : item.name, item.input) ??
    (item.category === "shell" ? item.target : undefined);
  const steps =
    item.category === "plan"
      ? fields.find(([key]) => ["plan", "todos", "items"].includes(key))?.[1]
      : undefined;
  const checklist = Array.isArray(steps)
    ? steps
        .flatMap((step: unknown) => {
          if (typeof step === "string") return [step];
          if (step && typeof step === "object") {
            const rec = step as { step?: unknown; content?: unknown; text?: unknown; status?: unknown; state?: unknown };
            const title = rec.step ?? rec.content ?? rec.text;
            const st = String(rec.status ?? rec.state ?? "");
            if (typeof title === "string") {
              return [`${["completed", "done"].includes(st) ? "✓" : "•"} ${title}`];
            }
          }
          return [];
        })
        .join("\n")
    : undefined;
  const targetText = checklist || (item.paths?.length ? item.paths.join("\n") : item.target);
  const label = TARGET_LABELS[item.category ?? "other"] ?? "Параметры";
  const keys = fields.map(([key]) => key).filter((key) => key !== "description");
  const fallback = keys.length ? keys.join(", ") : undefined;
  return (
    <div data-slot="active-tool" className="mt-1.5 min-w-0 space-y-1">
      {typeof description === "string" && description.trim() && (
        <p className="text-sm wrap-anywhere text-foreground">{description}</p>
      )}
      {command ? (
        <pre
          data-slot="active-command"
          aria-label="Текущая команда"
          className="max-h-32 overflow-auto rounded-md border bg-muted px-3 py-2 text-xs leading-relaxed text-foreground"
        >
          <code className="block whitespace-pre-wrap wrap-anywhere font-mono">{command}</code>
        </pre>
      ) : (
        (targetText || fallback) && (
          <div className="max-h-32 overflow-auto rounded-md border px-3 py-2 text-xs">
            <span className="mr-2 text-muted-foreground">{targetText ? label : "Параметры"}</span>
            <span className="whitespace-pre-wrap wrap-anywhere font-mono">{targetText ?? fallback}</span>
          </div>
        )
      )}
    </div>
  );
}

function TranscriptRow({ item, active }: { item: TranscriptItem; active: boolean }) {
  if (item.kind === "tool") {
    return (
      <div className="px-4 py-1">
        <ToolCall
          name={item.name}
          title={item.state === "running" ? runningToolTitle(item.name, item.input) : undefined}
          state={item.state}
          input={item.input}
          output={item.output}
        />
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
  return (
    <ChatMessage
      mine={item.role === "user"}
      author={item.role === "user" ? "Вы" : item.model ?? "Агент"}
      text={item.text}
    />
  );
}

function SessionDetailView({ params, layout }: ScreenComponentProps<SessionDetailParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const id = params.id;

  const [viewer, setViewer] = useState<ViewerSummary | null>(null);
  const [managed, setManaged] = useState(id);
  const [session, setSession] = useState<SessionGetResponse | null>(null);
  const [goal, setGoal] = useState<SessionGoal | null | undefined>(undefined);
  const [sessionLoading, setSessionLoading] = useState(false);
  const [tail, setTail] = useState<SessionReadResponse | null>(null);
  const [readLoading, setReadLoading] = useState(true);
  const [readError, setReadError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState("");
  const [discussOpen, setDiscussOpen] = useState(false);
  const [goalOpen, setGoalOpen] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [history, setHistory] = useState<{ records: SessionRecord[]; hasEarlier: boolean }>();
  const lastTailRef = useRef<SessionReadResponse | null>(null);
  const idRef = useRef(id);
  idRef.current = id;
  const managedRef = useRef(managed);
  managedRef.current = managed;
  const readRequestRef = useRef(0);
  const sessionRequestRef = useRef(0);
  const goalEpochRef = useRef(0);

  const changeGoal = useCallback((next: SessionGoal | null, source?: "read" | "mutation") => {
    // A goal mutation is newer than any parent session.get already in flight.
    if (source === "mutation") goalEpochRef.current += 1;
    setGoal(next);
  }, []);

  const sendAction = useAction<Record<string, unknown>, { receipt: { status: string } }>("session.send");
  const resumeAction = useAction<
    Record<string, unknown>,
    { session?: string; receipt?: { status: string } }
  >("session.resume");
  const interruptAction = useAction<{ session: string }, { interrupted: boolean }>("session.interrupt");

  useEffect(() => {
    sessionRequestRef.current += 1;
    readRequestRef.current += 1;
    goalEpochRef.current += 1;
    setManaged(id);
    setHistory(undefined);
    setGoal(undefined);
    setGoalOpen(false);
    lastTailRef.current = null;
  }, [id]);

  useEffect(() => {
    let active = true;
    void client
      .viewer()
      .then((v) => {
        if (active) setViewer(v);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client]);

  const inspect = /^s-[0-9a-z-]+$/i.test(managed) && (viewer === null || viewerCan(viewer, "session.get"));

  const loadRead = useCallback(async () => {
    const requestId = idRef.current;
    const requestSeq = ++readRequestRef.current;
    const current = () => idRef.current === requestId && readRequestRef.current === requestSeq;
    setReadError(null);
    try {
      const nextTail = await client.call<SessionReadResponse>("session.read", {
        session: id,
        mode: "full",
        locators: "all",
        maxBytes: 65536,
        window: { limit: layout === "card" ? 20 : 200 },
      });
      if (!current()) return;
      const prevTail = lastTailRef.current;
      if (prevTail !== null && nextTail !== prevTail) {
        const tailRecords = nextTail.records ?? [];
        const prevRecords = prevTail.records ?? [];
        const boundary = tailRecords[0]?.locator;
        const overlap = boundary ? prevRecords.findIndex((record) => record.locator === boundary) : -1;
        if (overlap > 0) {
          setHistory((cur) => ({
            records: [...(cur?.records ?? []), ...prevRecords.slice(0, overlap)],
            hasEarlier: cur?.hasEarlier ?? !!prevTail.page?.hasEarlier,
          }));
        } else if (overlap === -1 && boundary !== undefined) {
          setHistory(undefined);
        }
      }
      lastTailRef.current = nextTail;
      setTail(nextTail);
    } catch (err) {
      if (!current()) return;
      setReadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (current()) setReadLoading(false);
    }
  }, [client, id, layout]);

  const loadSession = useCallback(async () => {
    if (!inspect) return;
    const requestManaged = managed;
    const requestId = idRef.current;
    const requestSeq = ++sessionRequestRef.current;
    const requestGoalEpoch = goalEpochRef.current;
    const current = () =>
      sessionRequestRef.current === requestSeq &&
      idRef.current === requestId &&
      managedRef.current === requestManaged;
    setSessionLoading(true);
    try {
      const data = await client.call<SessionGetResponse>("session.get", { id: requestManaged });
      if (!current()) return;
      setSession(data);
      if (data.goal !== undefined && goalEpochRef.current === requestGoalEpoch) setGoal(data.goal);
    } catch {
      // Unmanaged or inaccessible detail stays gracefully omitted.
    } finally {
      if (current()) setSessionLoading(false);
    }
  }, [client, inspect, managed]);

  useEffect(() => {
    setReadLoading(true);
    void loadRead();
    void loadSession();
  }, [loadRead, loadSession]);

  useLive("session.*", {
    onEvent: () => {
      void loadRead();
      void loadSession();
    },
  });

  const records = useMemo(
    () => [...(history?.records ?? []), ...(tail?.records ?? [])],
    [history, tail],
  );
  const items = useMemo(() => itemsOf(records), [records]);
  const state = session?.state ?? "unknown";
  const running = state === "running";
  const resume = state === "ended" || state === "unknown";
  const canSend =
    !(inspect && sessionLoading && session === null) &&
    viewerCan(viewer, resume ? "session.resume" : "session.send");
  const canStop = running && viewerCan(viewer, "session.interrupt");
  const last = items.at(-1);
  const activeKey =
    last?.kind === "tool" && last.state === "running" && session?.state === "running"
      ? last.key
      : undefined;
  const before = records[0]?.locator ?? tail?.page?.before;
  const canLoad = !!before && (history?.hasEarlier ?? tail?.page?.hasEarlier);

  // A single wheel gesture can trigger both wheel and scroll before React
  // commits loadingEarlier. Claim the cursor synchronously to avoid a double prepend.
  const loadingCursor = useRef<string | null>(null);
  const loadEarlier = async () => {
    if (!canLoad || !before || loadingEarlier || loadingCursor.current === before) return;
    loadingCursor.current = before;
    setLoadingEarlier(true);
    setHistoryError("");
    try {
      const page = await client.call<SessionReadResponse>("session.read", {
        session: id,
        mode: "full",
        locators: "all",
        maxBytes: 65536,
        window: { limit: 200, before },
      });
      if (page.coverage?.status === "unavailable") {
        throw new Error(page.coverage.reason ?? "История недоступна");
      }
      const pageRecords = page.records ?? [];
      const nextBefore = page.page?.before ?? pageRecords[0]?.locator;
      setHistory((current) => ({
        records: [...pageRecords, ...(current?.records ?? [])],
        hasEarlier: !!page.page?.hasEarlier && !!nextBefore && nextBefore !== before,
      }));
    } catch (error) {
      loadingCursor.current = null;
      setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const send = async (text: string) => {
    setReceipt("");
    if (resume) {
      const result = await resumeAction.call({ session: managed, prompt: text });
      if (result.session) setManaged(result.session);
      setReceipt(result.receipt?.status === "queued" ? "В очереди" : "Сессия продолжена");
    } else {
      const result = await sendAction.call({
        session: managed,
        message: text,
        ...(running ? { into: "turn" as const } : {}),
      });
      setReceipt(result.receipt.status === "queued" ? "В очереди" : "Отправлено");
    }
    void loadRead();
    void loadSession();
  };

  const stop = async () => {
    setReceipt("");
    const result = await interruptAction.call({ session: managed });
    void loadRead();
    void loadSession();
    if (!result.interrupted) throw new Error("Ход не прерван. Проверьте состояние сессии.");
    setReceipt("Ход прерван");
  };

  const brokenMcp =
    session?.mcpServers?.filter((m) => m.status === "failed" || m.status === "needs-auth") ?? [];

  const canManageGoal =
    /^s-[0-9a-z-]+$/i.test(managed) &&
    (viewerCan(viewer, "session.goal.get") || viewerCan(viewer, "session.goal.create"));
  const showGoalPanel = /^s-[0-9a-z-]+$/i.test(managed) && (goal != null || goalOpen);

  // Compact card layout
  if (layout === "card") {
    const lastTurn = [...items].reverse().find((it) => it.kind === "turn");
    return (
      <Card data-slot="session-card" className="flex min-w-0 flex-col gap-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <StateRing state={SESSION_STATE_RING[state]} label={SESSION_STATE_LABEL[state]} />
            <code className="text-xs font-semibold">{id}</code>
            {session?.model && <Badge variant="secondary">{session.model}</Badge>}
            <GoalSummaryBadge goal={goal} />
          </div>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.entity("session", id))}
          >
            Открыть
          </Button>
        </div>
        {brokenMcp.length > 0 && (
          <p className="text-xs text-destructive">MCP: {brokenMcp.length} с ошибкой</p>
        )}
        {lastTurn && lastTurn.kind === "turn" && (
          <p className="line-clamp-3 text-xs text-muted-foreground">{lastTurn.text}</p>
        )}
      </Card>
    );
  }

  return (
    <div data-slot="session-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-w-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <button
          type="button"
          className="text-sm text-muted-foreground hover:underline"
          onClick={() => nav.navigate(target.screen("sessions.list"))}
        >
          Сессии
        </button>
        <span className="text-muted-foreground">/</span>
        <StateRing state={SESSION_STATE_RING[state]} label={SESSION_STATE_LABEL[state]} />
        <CopyValue value={id} name="Скопировать идентификатор сессии" />
        {session?.run && (
          <button
            type="button"
            className="text-xs font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("run", session.run!))}
          >
            {session.run}
          </button>
        )}
        {session?.model && <Badge variant="secondary">{session.model}</Badge>}
        <GoalSummaryBadge goal={goal} />
        {session?.effort && (
          <span data-slot="session-effort" className="shrink-0 text-xs text-muted-foreground">
            Усилие: {session.effort}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {session?.usage && (() => {
            const formatted = formatSessionUsage(session.usage);
            return (
              <span
                data-slot="session-usage"
                className="shrink-0 text-xs text-muted-foreground tabular-nums"
                title={formatted.title}
              >
                {formatted.label}
              </span>
            );
          })()}
          {canManageGoal && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-slot="session-goal-toggle"
              aria-expanded={showGoalPanel}
              onClick={() => setGoalOpen((v) => !v)}
            >
              Цель
            </Button>
          )}
          <Button type="button" size="xs" variant="ghost" onClick={() => setDiscussOpen((v) => !v)}>
            Обсудить
          </Button>
        </div>
      </header>

      {discussOpen && (
        <div className="border-b p-3">
          <DiscussDraft
            open={discussOpen}
            draft={{
              target: target.entity("session", id),
              refs: [{ kind: "session", id }],
              text: `Посмотри сессию ${id}`,
            }}
            onSend={async (draft) => {
              await client.ui.discuss(draft);
              setDiscussOpen(false);
            }}
            onClose={() => setDiscussOpen(false)}
          />
        </div>
      )}

      {showGoalPanel && (
        <GoalPanel
          sessionId={managed}
          goal={goal}
          viewer={viewer}
          sessionState={state}
          compactEmpty={layout === "pane" && !goalOpen}
          onChange={changeGoal}
        />
      )}

      {brokenMcp.length > 0 && (
        <div
          role="alert"
          data-slot="session-mcp-alert"
          className="border-b bg-destructive/10 px-4 py-2 text-xs text-destructive"
        >
          <strong>Проблемы MCP в сессии:</strong>{" "}
          {brokenMcp
            .map((m) => `${m.server} (${m.status}${m.error ? `: ${m.error}` : m.reason ? `: ${m.reason}` : ""})`)
            .join(" · ")}
        </div>
      )}

      {tail?.coverage && tail.coverage.reason && (
        <p role="alert" className="px-4 py-2 text-xs text-destructive">
          {tail.coverage.reason}
        </p>
      )}

      {readLoading && tail === null ? (
        <p role="status" className="flex-1 p-4 text-sm text-muted-foreground">
          Загружаю диалог…
        </p>
      ) : readError !== null ? (
        <p role="alert" className="flex-1 p-4 text-sm text-destructive">
          Не удалось прочитать диалог. {readError}
        </p>
      ) : (
        <ChatViewport
          items={items}
          onReachStart={canLoad ? loadEarlier : undefined}
          onLoadEarlier={canLoad ? loadEarlier : undefined}
          loadingEarlier={loadingEarlier}
          preserveScrollAnchor={!!(history || tail?.page?.hasEarlier)}
          itemKey={(item) => item.key}
          renderItem={(item) => <TranscriptRow item={item} active={item.key === activeKey} />}
          empty="В этой сессии пока нет сообщений."
        />
      )}

      {historyError && <Alert>Не удалось загрузить историю. {historyError}</Alert>}
      {running && <ChatStatus>Агент работает</ChatStatus>}
      {(canSend || canStop) && (
        <ChatComposer
          placeholder={
            resume ? "Продолжить сессию" : running ? "Уточнить задачу в текущем ходе" : "Написать агенту"
          }
          sendLabel={resume ? "Продолжить сессию" : running ? "Направить в текущий ход" : "Отправить"}
          toolbar={receipt && <small role="status">{receipt}</small>}
          onSend={canSend ? send : undefined}
          onStop={canStop ? stop : undefined}
        />
      )}
    </div>
  );
}

export const SessionDetailScreen = defineScreen<SessionDetailParams>({
  id: "sessions.session",
  title: "Сессия",
  layouts: ["full", "pane", "card"],
  component: SessionDetailView,
});
