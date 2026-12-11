import { definePlugin, EntityLink, PageLink, recordList, useCall, useProjection } from "@niwa-labs/cockpit-sdk";
import { Badge, PageSection } from "@niwa-labs/ui-kit";

import { TimerFired, timerList, type PendingSleep, type TimerEntity } from "../records.ts";

const refreshOn = { types: ["timer.*"] };
const recent = recordList({ types: ["timer.fired", "timer.slept"] }, 30);
const dateTime = new Intl.DateTimeFormat("ru", { dateStyle: "medium", timeStyle: "medium" });
const durationFormats = {
  hour: new Intl.NumberFormat("ru", { style: "unit", unit: "hour", unitDisplay: "long" }),
  minute: new Intl.NumberFormat("ru", { style: "unit", unit: "minute", unitDisplay: "long" }),
  second: new Intl.NumberFormat("ru", { style: "unit", unit: "second", unitDisplay: "long" }),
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

function nameOf(entry: TimerEntity): string {
  if (entry.description === undefined) return entry.name;
  const automatic = /^(?:every \d+(?:\.\d+)?ms|daily \d\d:\d\d(?::\d\d)?(?: \S+)?|at \d{4}-\d\d-\d\dT[^\s]+|cron .+)$/;
  return automatic.test(entry.description) ? entry.name : entry.description;
}

function pending(timers: TimerEntity[]): TimerEntity[] {
  return timers
    .filter((item) => !item.paused && item.nextDue !== null)
    .sort((a, b) => (a.nextDue ?? Infinity) - (b.nextDue ?? Infinity));
}

function TimerRows({ rows }: { rows: TimerEntity[] }) {
  return (
    <ul className="divide-y">
      {rows.map((entry) => (
        <li key={entry.name} className="min-w-0 flex flex-col gap-1 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold wrap-anywhere">{nameOf(entry)}</p>
            {entry.paused && <Badge variant="secondary">На паузе</Badge>}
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
        <TimerRows rows={upcoming.slice(0, 4)} />
      )}
      {sleepRows.length > 0 && <p className="text-sm text-muted-foreground">Ожидают пробуждения · {sleepRows.length}</p>}
      <PageLink to="/timers" className="text-sm text-primary hover:underline">Все таймеры →</PageLink>
    </PageSection>
  );
}

function Timers() {
  const timers = useCall(timerList, { limit: 100 }, { refreshOn });
  const events = useProjection(recent);
  const timerRows = timers.data?.timers ?? [];
  const sleepRows = timers.data?.sleeps ?? [];
  const upcoming = pending(timerRows);
  const next = upcoming[0];
  const paused = timerRows.filter((entry) => entry.paused === true);
  const finished = timerRows.filter((entry) => !entry.paused && entry.nextDue === null);
  const names = new Map<string, string>(timerRows.map((entry) => [entry.name, nameOf(entry)]));
  return (
    <>
      <PageSection title="Расписание">
        {timers.isPending ? <p role="status">Загружаю расписание…</p> : timers.isError ? (
          <p role="alert">Не удалось загрузить расписание.</p>
        ) : next === undefined || next.nextDue === null ? <p>Предстоящих срабатываний нет.</p> : (
          <>
            <div className="rounded-md border bg-card px-4 py-2">
              <p className="text-sm text-muted-foreground">Ближайшее срабатывание</p>
              <p className="mt-1 text-base font-semibold wrap-anywhere">{nameOf(next)}</p>
              <p className="mt-1 flex flex-wrap gap-2 text-sm">
                <Clock at={next.nextDue} />
                {next.schedule.kind !== "at" && <span className="text-muted-foreground"><Schedule value={next.schedule} /></span>}
                {next.maxFires !== undefined && (
                  <span className="text-muted-foreground">Срабатываний: {next.fireCount ?? 0} / {next.maxFires}</span>
                )}
              </p>
            </div>
            {upcoming.length > 1 && <TimerRows rows={upcoming.slice(1)} />}
          </>
        )}
      </PageSection>
      <WaitingSteps sleeps={sleepRows} />
      {paused.length > 0 && <PageSection title="На паузе"><TimerRows rows={paused} /></PageSection>}
      {finished.length > 0 && <PageSection title="Без следующего срабатывания"><TimerRows rows={finished} /></PageSection>}
      <PageSection title="Последние срабатывания и пробуждения">
        {events.length === 0 ? <p>Срабатываний и пробуждений пока нет.</p> : (
          <ul className="divide-y">
            {events.toReversed().map((record) => {
              const parsed = TimerFired.schema.safeParse(record.data);
              const fired = record.type === "timer.fired";
              const title = fired && parsed.success
                ? names.get(parsed.data.timer) ?? parsed.data.timer
                : fired ? "Срабатывание таймера" : "Шаг возобновлён";
              return (
                <li key={record.id} className="min-w-0 flex flex-col gap-1 py-2">
                  <p className="font-medium wrap-anywhere">{title}</p>
                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                    <Badge variant="secondary">{fired ? "Срабатывание" : "Пробуждение"}</Badge>
                    <Clock at={record.at} />
                    <PageLink to={"/journal?record=" + encodeURIComponent(record.id)} className="text-primary hover:underline">В журнале</PageLink>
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
    ctx.pages.add({ path: "/timers", title: "Таймеры", nav: { order: 37 }, commandHeading: true, component: Timers });
    ctx.slots.register("home.tile", { key: "timers", order: 30, component: TimerTile });
  },
});
