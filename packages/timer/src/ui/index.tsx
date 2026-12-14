/**
 * Trusted UI screen for `@niwa-labs/timer`:
 * - `timers.list`: schedule manager, create/edit with preview, pause/resume/trigger/remove, waiting sleeps
 */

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
import {
  Badge,
  Button,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  PageSection,
  Tabs,
  TabsList,
  TabsTrigger,
} from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import {
  timerList,
  timerPause,
  timerRemove,
  timerResume,
  timerTrigger,
  type PendingSleep,
  type TimerEntity,
  type TimerStatus,
} from "../records.ts";
import { isAutomaticDescription, TimerForm } from "./timer-form.tsx";

type TimerListOutput = z.output<typeof timerList.output>;
type TimerTriggerOutput = z.output<typeof timerTrigger.output>;
type FilterTab = "all" | "active" | "paused" | "finished";

const dateTime = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "medium" });
const durationFormats = {
  hour: new Intl.NumberFormat("ru", { style: "unit", unit: "hour", unitDisplay: "long" }),
  minute: new Intl.NumberFormat("ru", { style: "unit", unit: "minute", unitDisplay: "long" }),
  second: new Intl.NumberFormat("ru", { style: "unit", unit: "second", unitDisplay: "long" }),
};

const STATUS_META: Record<
  TimerStatus,
  { readonly label: string; readonly variant: "default" | "secondary" | "destructive" | "outline" }
> = {
  active: { label: "Активен", variant: "default" },
  paused: { label: "На паузе", variant: "secondary" },
  error_paused: { label: "Остановлен по ошибкам", variant: "destructive" },
  completed: { label: "Завершён", variant: "outline" },
  expired: { label: "Истёк", variant: "outline" },
};

function Clock({ at }: { at: number }) {
  return <time dateTime={new Date(at).toISOString()}>{dateTime.format(at)}</time>;
}

function Interval({ value }: { value: number }) {
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor(value / 60_000) % 60;
  const seconds = (value / 1_000) % 60;
  const parts = [
    hours && durationFormats.hour.format(hours),
    minutes && durationFormats.minute.format(minutes),
    (seconds || !(hours || minutes)) && durationFormats.second.format(seconds),
  ].filter(Boolean);
  return <>Интервал · {parts.join(" ")}</>;
}

function Schedule({ value }: { value: TimerEntity["schedule"] }) {
  switch (value.kind) {
    case "daily":
      return (
        <>
          Ежедневно в {value.time} {value.timeZone ? `(${value.timeZone})` : "по времени хоста"}
        </>
      );
    case "every":
      return <Interval value={value.ms} />;
    case "at":
      return (
        <>
          Однократно · <Clock at={value.at} />
        </>
      );
    case "cron":
      return (
        <>
          Cron · <code>{value.expr}</code>
          {value.timeZone ? ` (${value.timeZone})` : ""}
        </>
      );
  }
}

function StatusBadge({ status }: { status: TimerStatus }) {
  const meta = STATUS_META[status];
  return <Badge variant={meta.variant}>{meta.label}</Badge>;
}

function nameOf(entry: TimerEntity): string {
  if (isAutomaticDescription(entry.description)) return entry.name;
  return entry.description!;
}

function pending(timers: TimerEntity[]): TimerEntity[] {
  return timers
    .filter((item) => item.status === "active" && item.nextDue !== null)
    .sort((a, b) => (a.nextDue ?? Infinity) - (b.nextDue ?? Infinity));
}

function matchesTab(entry: TimerEntity, tab: FilterTab): boolean {
  switch (tab) {
    case "all":
      return true;
    case "active":
      return entry.status === "active";
    case "paused":
      return entry.status === "paused" || entry.status === "error_paused";
    case "finished":
      return entry.status === "completed" || entry.status === "expired";
  }
}

interface TimerRowProps {
  readonly entry: TimerEntity;
  readonly highlighted: boolean;
  readonly editing: boolean;
  readonly onToggleEdit: () => void;
  readonly onChanged: () => void;
}

function TimerRow({ entry, highlighted, editing, onToggleEdit, onChanged }: TimerRowProps) {
  const { navigate } = useNavigation();
  const triggerAction = useAction<{ name: string }, TimerTriggerOutput>(timerTrigger.name);
  const pauseAction = useAction<{ name: string }, TimerEntity>(timerPause.name);
  const resumeAction = useAction<{ name: string }, TimerEntity>(timerResume.name);
  const removeAction = useAction<{ name: string }, { name: string; removed: true }>(timerRemove.name);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const isDynamic = entry.source === "dynamic";
  const isPaused = entry.status === "paused" || entry.status === "error_paused";
  const busy = triggerAction.pending || pauseAction.pending || resumeAction.pending || removeAction.pending;
  const actionError = triggerAction.error ?? pauseAction.error ?? resumeAction.error ?? removeAction.error;
  const displayName = nameOf(entry);

  const runNow = async () => {
    setNotice(undefined);
    try {
      const receipt = await triggerAction.call({ name: String(entry.name) });
      setNotice(`Запущено вручную (${receipt.firing})`);
      onChanged();
    } catch {
      // shown via actionError
    }
  };

  const pauseTimer = async () => {
    setNotice(undefined);
    try {
      await pauseAction.call({ name: String(entry.name) });
      onChanged();
    } catch {
      // shown via actionError
    }
  };

  const resumeTimer = async () => {
    setNotice(undefined);
    try {
      await resumeAction.call({ name: String(entry.name) });
      onChanged();
    } catch {
      // shown via actionError
    }
  };

  const removeTimer = async () => {
    setNotice(undefined);
    try {
      await removeAction.call({ name: String(entry.name) });
      setConfirmRemove(false);
      onChanged();
    } catch {
      // shown via actionError
    }
  };

  return (
    <li className={`min-w-0 flex flex-col gap-1.5 py-3 ${highlighted ? "bg-accent/30 px-2 rounded" : ""}`}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold wrap-anywhere">{displayName}</p>
        {displayName !== entry.name && <code className="text-xs text-muted-foreground">{entry.name}</code>}
        <StatusBadge status={entry.status} />
        {entry.overlap === "skip" && <Badge variant="outline">Без наложений</Badge>}
        {entry.source === "static" && <Badge variant="ghost">Статический</Badge>}
      </div>

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <span>
          <Schedule value={entry.schedule} />
        </span>
        {entry.nextDue !== null && entry.schedule.kind !== "at" && (
          <span>
            Следующее · <Clock at={entry.nextDue} />
          </span>
        )}
        {entry.maxFires !== undefined && (
          <span>
            Срабатываний: {entry.fireCount ?? 0} / {entry.maxFires}
          </span>
        )}
        {entry.maxFires === undefined && entry.source === "dynamic" && (entry.fireCount ?? 0) > 0 && (
          <span>Срабатываний: {entry.fireCount}</span>
        )}
        {entry.autoPauseAfter !== undefined && (
          <span>
            Автопауза: {entry.consecutiveFailures ?? 0} / {entry.autoPauseAfter}
          </span>
        )}
        {entry.generation !== undefined && entry.generation > 1 && <span>Поколение {entry.generation}</span>}
      </p>

      {(entry.lastError || (entry.consecutiveFailures ?? 0) > 0) && (
        <p className="text-xs text-destructive wrap-anywhere">
          Ошибок подряд: {entry.consecutiveFailures ?? 0}
          {entry.lastError ? ` · ${entry.lastError}` : ""}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {isDynamic && (
          <Button type="button" size="xs" variant="secondary" disabled={busy} onClick={() => void runNow()}>
            Запустить сейчас
          </Button>
        )}
        {isDynamic && entry.status === "active" && (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void pauseTimer()}>
            Пауза
          </Button>
        )}
        {isDynamic && isPaused && (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void resumeTimer()}>
            Возобновить
          </Button>
        )}
        {isDynamic && (
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onToggleEdit}>
            {editing ? "Скрыть редактор" : "Изменить"}
          </Button>
        )}
        {isDynamic && !confirmRemove && (
          <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Удалить
          </Button>
        )}
        {isDynamic && confirmRemove && (
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-destructive">Удалить таймер?</span>
            <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => void removeTimer()}>
              Подтвердить
            </Button>
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setConfirmRemove(false)}>
              Отмена
            </Button>
          </span>
        )}
        <button
          type="button"
          className="text-xs text-primary hover:underline"
          onClick={() => navigate(target.screen("workflow.runs", { timer: entry.name }))}
        >
          Запуски →
        </button>
      </div>

      {notice && (
        <p role="status" className="text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {actionError && (
        <p role="alert" className="text-xs text-destructive">
          {actionError.message}
        </p>
      )}

      {editing && isDynamic && (
        <div className="pt-2">
          <TimerForm
            mode="edit"
            initial={entry}
            onSaved={() => {
              onToggleEdit();
              onChanged();
            }}
            onCancel={onToggleEdit}
          />
        </div>
      )}
    </li>
  );
}

function WaitingSteps({ sleeps }: { sleeps: PendingSleep[] }) {
  const { navigate } = useNavigation();
  if (sleeps.length === 0) return null;
  return (
    <PageSection title="Ожидают пробуждения">
      <ul className="divide-y">
        {sleeps.map((sleep) => (
          <li key={sleep.key} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
            <span className="font-medium wrap-anywhere">{sleep.target || "Ожидание шага"}</span>
            <span className="text-sm text-muted-foreground">
              Пробуждение · <Clock at={sleep.at} />
            </span>
            {sleep.run && (
              <button
                type="button"
                className="text-sm text-primary underline hover:opacity-80"
                onClick={() => navigate(target.entity("run", sleep.run!))}
              >
                {sleep.run}
              </button>
            )}
          </li>
        ))}
      </ul>
    </PageSection>
  );
}

export const TimersListScreen = defineScreen({
  id: "timers.list",
  title: "Таймеры",
  layouts: ["full", "pane"],
  component: function TimersListComponent({ params }: ScreenComponentProps) {
    const client = useNiwa();
    const initialTab: FilterTab =
      params.tab === "active" || params.tab === "paused" || params.tab === "finished" ? params.tab : "all";
    const highlightName = typeof params.name === "string" ? params.name : undefined;

    const [data, setData] = useState<TimerListOutput | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<Error | null>(null);
    const [tab, setTab] = useState<FilterTab>(initialTab);
    const [createOpen, setCreateOpen] = useState(false);
    const [editingName, setEditingName] = useState<string | undefined>(undefined);

    const reload = useCallback(async () => {
      try {
        const res = await client.call<TimerListOutput>(timerList.name, { limit: 100, detail: "full" });
        setData(res);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        setLoading(false);
      }
    }, [client]);

    useEffect(() => {
      void reload();
    }, [reload]);

    useLive("surface.live:slice:timers.next", {
      onEvent: () => {
        void reload();
      },
    });
    useLive("surface.live:slice:timers.errors", {
      onEvent: () => {
        void reload();
      },
    });

    const timerRows = data?.timers ?? [];
    const sleepRows = data?.sleeps ?? [];
    const upcoming = pending(timerRows);
    const next = upcoming[0];
    const counts = {
      all: timerRows.length,
      active: timerRows.filter((e) => matchesTab(e, "active")).length,
      paused: timerRows.filter((e) => matchesTab(e, "paused")).length,
      finished: timerRows.filter((e) => matchesTab(e, "finished")).length,
    };
    const filtered = timerRows.filter((entry) => matchesTab(entry, tab));

    return (
      <div className="flex flex-col gap-4">
        <Collapsible open={createOpen} onOpenChange={setCreateOpen}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CollapsibleTrigger
              render={
                <Button type="button" size="sm" variant={createOpen ? "outline" : "default"}>
                  {createOpen ? "Скрыть форму" : "+ Создать таймер"}
                </Button>
              }
            />
          </div>
          <CollapsibleContent className="pt-3">
            <TimerForm
              mode="create"
              onSaved={() => {
                setCreateOpen(false);
                void reload();
              }}
              onCancel={() => setCreateOpen(false)}
            />
          </CollapsibleContent>
        </Collapsible>

        <PageSection title="Расписание">
          {loading && data === null ? (
            <p role="status">Загружаю расписание…</p>
          ) : error !== null && data === null ? (
            <p role="alert">Не удалось загрузить расписание.</p>
          ) : (
            <>
              {next !== undefined && next.nextDue !== null && (tab === "all" || tab === "active") && (
                <div className="mb-3 rounded-md border bg-card px-4 py-2.5">
                  <p className="text-sm text-muted-foreground">Ближайшее срабатывание</p>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <p className="text-base font-semibold wrap-anywhere">{nameOf(next)}</p>
                    <StatusBadge status={next.status} />
                  </div>
                  <p className="mt-1 flex flex-wrap gap-2 text-sm">
                    <Clock at={next.nextDue} />
                    {next.schedule.kind !== "at" && (
                      <span className="text-muted-foreground">
                        <Schedule value={next.schedule} />
                      </span>
                    )}
                    {next.maxFires !== undefined && (
                      <span className="text-muted-foreground">
                        Срабатываний: {next.fireCount ?? 0} / {next.maxFires}
                      </span>
                    )}
                  </p>
                </div>
              )}

              <Tabs value={tab} onValueChange={(v) => setTab(v as FilterTab)} className="mb-2">
                <TabsList>
                  <TabsTrigger value="all">Все ({counts.all})</TabsTrigger>
                  <TabsTrigger value="active">Активные ({counts.active})</TabsTrigger>
                  <TabsTrigger value="paused">На паузе ({counts.paused})</TabsTrigger>
                  <TabsTrigger value="finished">Завершённые ({counts.finished})</TabsTrigger>
                </TabsList>
              </Tabs>

              {filtered.length === 0 ? (
                <p className="desk-empty">
                  {timerRows.length === 0 ? "Таймеров пока нет." : "Нет таймеров в выбранной категории."}
                </p>
              ) : (
                <ul className="divide-y">
                  {filtered.map((entry) => (
                    <TimerRow
                      key={entry.name}
                      entry={entry}
                      highlighted={highlightName === entry.name}
                      editing={editingName === entry.name}
                      onToggleEdit={() => setEditingName((prev) => (prev === entry.name ? undefined : entry.name))}
                      onChanged={() => void reload()}
                    />
                  ))}
                </ul>
              )}
            </>
          )}
        </PageSection>

        <WaitingSteps sleeps={sleepRows} />
      </div>
    );
  },
});

const bundle: UiModuleBundle = {
  id: "timers",
  screens: {
    "timers.list": TimersListScreen,
  },
};

export default bundle;
export { compileWeeklyCron, formatWeeklyDow, isAutomaticDescription, parseSimpleWeeklyCron, TimerForm } from "./timer-form.tsx";
