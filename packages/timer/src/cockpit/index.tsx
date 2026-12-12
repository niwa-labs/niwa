import {
  definePlugin,
  EntityLink,
  PageLink,
  recordList,
  useAction,
  useCall,
  useProjection,
  useViewer,
} from "@niwa-labs/cockpit-sdk";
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
import { useState } from "react";

import {
  TimerFired,
  TimerSkipped,
  timerCreate,
  timerList,
  timerPause,
  timerRemove,
  timerResume,
  timerTrigger,
  timerUpdate,
  type PendingSleep,
  type TimerEntity,
  type TimerStatus,
} from "../records.ts";
import { isAutomaticDescription, TimerForm } from "./timer-form.tsx";

const refreshOn = { types: ["timer.*", "workflow.run.finished"] };
const recent = recordList({ types: ["timer.fired", "timer.skipped", "timer.slept"] }, 30);
const dateTime = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "medium" });
const durationFormats = {
  hour: new Intl.NumberFormat("ru", { style: "unit", unit: "hour", unitDisplay: "long" }),
  minute: new Intl.NumberFormat("ru", { style: "unit", unit: "minute", unitDisplay: "long" }),
  second: new Intl.NumberFormat("ru", { style: "unit", unit: "second", unitDisplay: "long" }),
};

type FilterTab = "all" | "active" | "paused" | "finished";

const STATUS_META: Record<TimerStatus, { readonly label: string; readonly variant: "default" | "secondary" | "destructive" | "outline" }> = {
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
      return <>Ежедневно в {value.time} {value.timeZone ? `(${value.timeZone})` : "по времени хоста"}</>;
    case "every":
      return <Interval value={value.ms} />;
    case "at":
      return <>Однократно · <Clock at={value.at} /></>;
    case "cron":
      return <>Cron · <code>{value.expr}</code>{value.timeZone ? ` (${value.timeZone})` : ""}</>;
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

function CompactTimerRows({ rows }: { rows: TimerEntity[] }) {
  return (
    <ul className="divide-y">
      {rows.map((entry) => (
        <li key={entry.name} className="min-w-0 flex flex-col gap-1 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold wrap-anywhere">{nameOf(entry)}</p>
            <StatusBadge status={entry.status} />
          </div>
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span><Schedule value={entry.schedule} /></span>
            {entry.nextDue !== null && entry.schedule.kind !== "at" && <span>Следующее · <Clock at={entry.nextDue} /></span>}
            {entry.maxFires !== undefined && <span>Срабатываний: {entry.fireCount ?? 0} / {entry.maxFires}</span>}
          </p>
        </li>
      ))}
    </ul>
  );
}

interface TimerRowProps {
  readonly entry: TimerEntity;
  readonly editing: boolean;
  readonly onToggleEdit: () => void;
  readonly onChanged: () => void;
}

function TimerRow({ entry, editing, onToggleEdit, onChanged }: TimerRowProps) {
  const viewer = useViewer();
  const triggerAction = useAction(timerTrigger);
  const pauseAction = useAction(timerPause);
  const resumeAction = useAction(timerResume);
  const removeAction = useAction(timerRemove);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [notice, setNotice] = useState<string | undefined>(undefined);

  const isDynamic = entry.source === "dynamic";
  const isPaused = entry.status === "paused" || entry.status === "error_paused";
  const canTrigger = isDynamic && viewer.can(timerTrigger);
  const canPause = isDynamic && entry.status === "active" && viewer.can(timerPause);
  const canResume = isDynamic && isPaused && viewer.can(timerResume);
  const canUpdate = isDynamic && viewer.can(timerUpdate);
  const canRemove = isDynamic && viewer.can(timerRemove);
  const busy = triggerAction.isPending || pauseAction.isPending || resumeAction.isPending || removeAction.isPending;
  const actionError = triggerAction.error ?? pauseAction.error ?? resumeAction.error ?? removeAction.error;
  const displayName = nameOf(entry);

  const runNow = () => {
    setNotice(undefined);
    triggerAction.mutate(
      { name: String(entry.name) },
      {
        onSuccess: (receipt) => {
          setNotice(`Запущено вручную (${receipt.firing})`);
          onChanged();
        },
      },
    );
  };

  const pauseTimer = () => {
    setNotice(undefined);
    pauseAction.mutate({ name: String(entry.name) }, { onSuccess: () => onChanged() });
  };

  const resumeTimer = () => {
    setNotice(undefined);
    resumeAction.mutate({ name: String(entry.name) }, { onSuccess: () => onChanged() });
  };

  const removeTimer = () => {
    setNotice(undefined);
    removeAction.mutate(
      { name: String(entry.name) },
      {
        onSuccess: () => {
          setConfirmRemove(false);
          onChanged();
        },
      },
    );
  };

  return (
    <li className="min-w-0 flex flex-col gap-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-semibold wrap-anywhere">{displayName}</p>
        {displayName !== entry.name && <code className="text-xs text-muted-foreground">{entry.name}</code>}
        <StatusBadge status={entry.status} />
        {entry.overlap === "skip" && <Badge variant="outline">Без наложений</Badge>}
        {entry.source === "static" && <Badge variant="ghost">Статический</Badge>}
      </div>

      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
        <span><Schedule value={entry.schedule} /></span>
        {entry.nextDue !== null && entry.schedule.kind !== "at" && (
          <span>Следующее · <Clock at={entry.nextDue} /></span>
        )}
        {entry.maxFires !== undefined && (
          <span>Срабатываний: {entry.fireCount ?? 0} / {entry.maxFires}</span>
        )}
        {entry.maxFires === undefined && entry.source === "dynamic" && (entry.fireCount ?? 0) > 0 && (
          <span>Срабатываний: {entry.fireCount}</span>
        )}
        {entry.autoPauseAfter !== undefined && (
          <span>Автопауза: {entry.consecutiveFailures ?? 0} / {entry.autoPauseAfter}</span>
        )}
        {entry.generation !== undefined && entry.generation > 1 && (
          <span>Поколение {entry.generation}</span>
        )}
      </p>

      {(entry.lastError || (entry.consecutiveFailures ?? 0) > 0) && (
        <p className="text-xs text-destructive wrap-anywhere">
          Ошибок подряд: {entry.consecutiveFailures ?? 0}
          {entry.lastError ? ` · ${entry.lastError}` : ""}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {canTrigger && (
          <Button type="button" size="xs" variant="secondary" disabled={busy} onClick={runNow}>
            Запустить сейчас
          </Button>
        )}
        {canPause && (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={pauseTimer}>
            Пауза
          </Button>
        )}
        {canResume && (
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={resumeTimer}>
            Возобновить
          </Button>
        )}
        {canUpdate && (
          <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onToggleEdit}>
            {editing ? "Скрыть редактор" : "Изменить"}
          </Button>
        )}
        {canRemove && !confirmRemove && (
          <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => setConfirmRemove(true)}>
            Удалить
          </Button>
        )}
        {canRemove && confirmRemove && (
          <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-destructive">Удалить таймер?</span>
            <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={removeTimer}>
              Подтвердить
            </Button>
            <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setConfirmRemove(false)}>
              Отмена
            </Button>
          </span>
        )}
        <PageLink
          to={`/runs?timer=${encodeURIComponent(entry.name)}`}
          className="text-xs text-primary hover:underline"
        >
          Запуски →
        </PageLink>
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
  if (sleeps.length === 0) return null;
  return (
    <PageSection title="Ожидают пробуждения">
      <ul className="divide-y">
        {sleeps.map((sleep) => (
          <li key={sleep.key} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
            <span className="font-medium wrap-anywhere">{sleep.target || "Ожидание шага"}</span>
            <span className="text-sm text-muted-foreground">Пробуждение · <Clock at={sleep.at} /></span>
            {sleep.run && <EntityLink entity={{ kind: "run", id: sleep.run }} short />}
          </li>
        ))}
      </ul>
    </PageSection>
  );
}

function TimerTile() {
  const timers = useCall(timerList, { limit: 100 }, { refreshOn });
  const timerRows = timers.data?.timers ?? [];
  const sleepRows = timers.data?.sleeps ?? [];
  const upcoming = pending(timerRows);
  return (
    <PageSection title="Таймеры">
      {timers.isPending ? <p role="status">Загружаю расписание…</p> : timers.isError ? (
        <p role="alert">Не удалось загрузить расписание.</p>
      ) : upcoming.length === 0 ? <p>Ближайших срабатываний нет.</p> : (
        <CompactTimerRows rows={upcoming.slice(0, 4)} />
      )}
      {sleepRows.length > 0 && <p className="text-sm text-muted-foreground">Ожидают пробуждения · {sleepRows.length}</p>}
      <PageLink to="/timers" className="text-sm text-primary hover:underline">Все таймеры →</PageLink>
    </PageSection>
  );
}

function Timers() {
  const viewer = useViewer();
  const timers = useCall(timerList, { limit: 100, detail: "full" }, { refreshOn });
  const events = useProjection(recent);
  const [tab, setTab] = useState<FilterTab>("all");
  const [createOpen, setCreateOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | undefined>(undefined);

  const timerRows = timers.data?.timers ?? [];
  const sleepRows = timers.data?.sleeps ?? [];
  const upcoming = pending(timerRows);
  const next = upcoming[0];
  const counts = {
    all: timerRows.length,
    active: timerRows.filter((e) => matchesTab(e, "active")).length,
    paused: timerRows.filter((e) => matchesTab(e, "paused")).length,
    finished: timerRows.filter((e) => matchesTab(e, "finished")).length,
  };
  const filtered = timerRows.filter((entry) => matchesTab(entry, tab));
  const names = new Map<string, string>(timerRows.map((entry) => [entry.name, nameOf(entry)]));
  const canCreate = viewer.can(timerCreate);
  const refresh = () => {
    void timers.refetch();
  };

  return (
    <>
      {canCreate && (
        <Collapsible open={createOpen} onOpenChange={setCreateOpen} className="mb-4">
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
                refresh();
              }}
              onCancel={() => setCreateOpen(false)}
            />
          </CollapsibleContent>
        </Collapsible>
      )}

      <PageSection title="Расписание">
        {timers.isPending ? (
          <p role="status">Загружаю расписание…</p>
        ) : timers.isError ? (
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
                    <span className="text-muted-foreground"><Schedule value={next.schedule} /></span>
                  )}
                  {next.maxFires !== undefined && (
                    <span className="text-muted-foreground">Срабатываний: {next.fireCount ?? 0} / {next.maxFires}</span>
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
                    editing={editingName === entry.name}
                    onToggleEdit={() => setEditingName((prev) => (prev === entry.name ? undefined : entry.name))}
                    onChanged={refresh}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </PageSection>

      <WaitingSteps sleeps={sleepRows} />

      <PageSection title="Последние срабатывания и пробуждения">
        {events.length === 0 ? (
          <p className="desk-empty">Срабатываний и пробуждений пока нет.</p>
        ) : (
          <ul className="divide-y">
            {events.toReversed().map((record) => {
              if (record.type === "timer.fired") {
                const parsed = TimerFired.schema.safeParse(record.data);
                const title = parsed.success
                  ? (names.get(parsed.data.timer) ?? parsed.data.timer)
                  : "Срабатывание таймера";
                const manual = parsed.success && parsed.data.triggerSource === "manual";
                return (
                  <li key={record.id} className="min-w-0 flex flex-col gap-1 py-2">
                    <p className="font-medium wrap-anywhere">{title}</p>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <Badge variant={manual ? "default" : "secondary"}>
                        {manual ? "Ручной запуск" : "По расписанию"}
                      </Badge>
                      <Clock at={record.at} />
                      <PageLink to={"/journal?record=" + encodeURIComponent(record.id)} className="text-primary hover:underline">
                        В журнале
                      </PageLink>
                    </div>
                  </li>
                );
              }
              if (record.type === "timer.skipped") {
                const parsed = TimerSkipped.schema.safeParse(record.data);
                const title = parsed.success
                  ? (names.get(parsed.data.timer) ?? parsed.data.timer)
                  : "Пропуск срабатывания";
                const reasonLabel = !parsed.success
                  ? "Пропущено"
                  : parsed.data.reason === "overlap"
                    ? "Пропущено: наложение"
                    : parsed.data.reason === "error_paused"
                      ? "Пропущено: ошибки"
                      : "Пропущено: пауза";
                return (
                  <li key={record.id} className="min-w-0 flex flex-col gap-1 py-2">
                    <p className="font-medium wrap-anywhere">{title}</p>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <Badge variant="destructive">{reasonLabel}</Badge>
                      {parsed.success && parsed.data.activeRun && (
                        <EntityLink entity={{ kind: "run", id: parsed.data.activeRun }} short />
                      )}
                      <Clock at={record.at} />
                      <PageLink to={"/journal?record=" + encodeURIComponent(record.id)} className="text-primary hover:underline">
                        В журнале
                      </PageLink>
                    </div>
                  </li>
                );
              }
              return (
                <li key={record.id} className="min-w-0 flex flex-col gap-1 py-2">
                  <p className="font-medium wrap-anywhere">Шаг возобновлён</p>
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <Badge variant="secondary">Пробуждение</Badge>
                    <Clock at={record.at} />
                    <PageLink to={"/journal?record=" + encodeURIComponent(record.id)} className="text-primary hover:underline">
                      В журнале
                    </PageLink>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </PageSection>
    </>
  );
}

export default definePlugin({
  id: "timers",
  setup(ctx) {
    if (!ctx.viewer.can(timerList)) return;
    ctx.pages.add({ path: "/timers", title: "Таймеры", nav: { group: "execution", order: 37 }, commandHeading: true, component: Timers });
    ctx.slots.register("home.tile", { key: "timers", order: 30, component: TimerTile });
  },
});
