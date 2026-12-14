/**
 * Dynamic timer create/edit form with live `timer.preview` schedule verification.
 */

import { useAction, useNiwa } from "@niwa-labs/ui";
import { Button, cn } from "@niwa-labs/ui-kit";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { z } from "zod";

import {
  timerCreate,
  timerPreview,
  timerUpdate,
  type TimerEntity,
  type TimerOverlap,
  type TimerSchedule,
} from "../records.ts";

export type ScheduleMode = "at" | "every" | "daily" | "weekly" | "cron";
export type IntervalUnit = "seconds" | "minutes" | "hours" | "days";

type PreviewOutput = z.output<typeof timerPreview.output>;

const UNIT_MS: Record<IntervalUnit, number> = {
  seconds: 1_000,
  minutes: 60_000,
  hours: 3_600_000,
  days: 86_400_000,
};

const WEEK_DAYS: ReadonlyArray<{ readonly dow: number; readonly label: string }> = [
  { dow: 1, label: "Пн" },
  { dow: 2, label: "Вт" },
  { dow: 3, label: "Ср" },
  { dow: 4, label: "Чт" },
  { dow: 5, label: "Пт" },
  { dow: 6, label: "Сб" },
  { dow: 0, label: "Вс" },
];

const SCHEDULE_MODES: ReadonlyArray<{ readonly mode: ScheduleMode; readonly label: string }> = [
  { mode: "at", label: "Однократно" },
  { mode: "every", label: "Интервал" },
  { mode: "daily", label: "Ежедневно" },
  { mode: "weekly", label: "Еженедельно" },
  { mode: "cron", label: "Cron" },
];

const COMMON_TIMEZONES = [
  "UTC",
  "Europe/Moscow",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Los_Angeles",
  "Asia/Tokyo",
  "Asia/Singapore",
];

const previewDateTime = new Intl.DateTimeFormat("ru", {
  weekday: "short",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

const AUTOMATIC_DESC =
  /^(?:every \d+(?:\.\d+)?ms|daily \d\d:\d\d(?::\d\d)?(?: \S+)?|at \d{4}-\d\d-\d\dT[^\s]+|cron .+)$/;

export function isAutomaticDescription(text: string | undefined): boolean {
  return text === undefined || AUTOMATIC_DESC.test(text);
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toDateTimeLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function defaultAtLocal(): string {
  return toDateTimeLocal(Date.now() + 10 * 60_000);
}

/** Compile selected Mon–Sun cron DOW values (`0..6`) into a concise 5-field cron DOW token. */
export function formatWeeklyDow(days: readonly number[]): string | undefined {
  const unique = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (unique.length === 0) return undefined;
  if (unique.length === 7) return "*";
  const parts: string[] = [];
  let start = unique[0]!;
  let end = start;
  for (let i = 1; i < unique.length; i += 1) {
    const val = unique[i]!;
    if (val === end + 1) {
      end = val;
    } else {
      parts.push(
        end - start >= 2 ? `${String(start)}-${String(end)}` : start === end ? String(start) : `${String(start)},${String(end)}`,
      );
      start = val;
      end = val;
    }
  }
  parts.push(
    end - start >= 2 ? `${String(start)}-${String(end)}` : start === end ? String(start) : `${String(start)},${String(end)}`,
  );
  return parts.join(",");
}

/** Parse a simple weekly cron expression (`M H * * DOW`) back into `{ time, days }`, or `undefined`. */
export function parseSimpleWeeklyCron(expr: string): { time: string; days: number[] } | undefined {
  const match = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+([0-7,\-]+)$/.exec(expr.trim());
  if (!match) return undefined;
  const min = Number(match[1]);
  const hour = Number(match[2]);
  if (!Number.isInteger(min) || min < 0 || min > 59 || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    return undefined;
  }
  const days = new Set<number>();
  for (const part of match[3]!.split(",")) {
    if (part.includes("-")) {
      const [aStr, bStr] = part.split("-");
      const a = Number(aStr);
      const b = Number(bStr);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b > 7 || a > b) return undefined;
      for (let d = a; d <= b; d += 1) days.add(d === 7 ? 0 : d);
    } else {
      const d = Number(part);
      if (!Number.isInteger(d) || d < 0 || d > 7) return undefined;
      days.add(d === 7 ? 0 : d);
    }
  }
  if (days.size === 0 || days.size === 7) return undefined;
  return { time: `${pad2(hour)}:${pad2(min)}`, days: [...days] };
}

/** Compile form weekly state into a 5-field cron expression. */
export function compileWeeklyCron(time: string, days: readonly number[]): string | undefined {
  if (!/^\d{2}:\d{2}$/.test(time)) return undefined;
  const [hourStr, minStr] = time.split(":");
  const hour = Number(hourStr);
  const minute = Number(minStr);
  if (hour > 23 || minute > 59) return undefined;
  const dow = formatWeeklyDow(days);
  if (dow === undefined) return undefined;
  return `${String(minute)} ${String(hour)} * * ${dow}`;
}

interface FormState {
  name: string;
  description: string;
  mode: ScheduleMode;
  atValue: string;
  everyValue: string;
  everyUnit: IntervalUnit;
  timeValue: string;
  weekDays: number[];
  cronExpr: string;
  timeZone: string;
  overlap: TimerOverlap;
  maxFires: string;
  autoPauseAfter: string;
  payloadText: string;
}

function initialFormState(initial?: TimerEntity): FormState {
  const defaultTz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
    } catch {
      return "";
    }
  })();

  if (!initial) {
    return {
      name: "",
      description: "",
      mode: "daily",
      atValue: defaultAtLocal(),
      everyValue: "5",
      everyUnit: "minutes",
      timeValue: "09:00",
      weekDays: [1, 2, 3, 4, 5],
      cronExpr: "0 9 * * 1-5",
      timeZone: defaultTz,
      overlap: "skip",
      maxFires: "",
      autoPauseAfter: "",
      payloadText: "",
    };
  }

  let mode: ScheduleMode = "daily";
  let atValue = defaultAtLocal();
  let everyValue = "5";
  let everyUnit: IntervalUnit = "minutes";
  let timeValue = "09:00";
  let weekDays: number[] = [1, 2, 3, 4, 5];
  let cronExpr = "0 9 * * 1-5";
  let timeZone = "";

  switch (initial.schedule.kind) {
    case "at":
      mode = "at";
      atValue = toDateTimeLocal(initial.schedule.at);
      break;
    case "every": {
      mode = "every";
      const ms = initial.schedule.ms;
      if (ms % UNIT_MS.days === 0) {
        everyUnit = "days";
        everyValue = String(ms / UNIT_MS.days);
      } else if (ms % UNIT_MS.hours === 0) {
        everyUnit = "hours";
        everyValue = String(ms / UNIT_MS.hours);
      } else if (ms % UNIT_MS.minutes === 0) {
        everyUnit = "minutes";
        everyValue = String(ms / UNIT_MS.minutes);
      } else {
        everyUnit = "seconds";
        everyValue = String(Math.max(1, Math.round(ms / UNIT_MS.seconds)));
      }
      break;
    }
    case "daily":
      mode = "daily";
      timeValue = initial.schedule.time;
      timeZone = initial.schedule.timeZone ?? "";
      break;
    case "cron": {
      timeZone = initial.schedule.timeZone ?? "";
      cronExpr = initial.schedule.expr;
      const weekly = parseSimpleWeeklyCron(initial.schedule.expr);
      if (weekly) {
        mode = "weekly";
        timeValue = weekly.time;
        weekDays = weekly.days;
      } else {
        mode = "cron";
      }
      break;
    }
  }

  return {
    name: String(initial.name),
    description: isAutomaticDescription(initial.description) ? "" : (initial.description ?? ""),
    mode,
    atValue,
    everyValue,
    everyUnit,
    timeValue,
    weekDays,
    cronExpr,
    timeZone,
    overlap: initial.overlap ?? "parallel",
    maxFires: initial.maxFires !== undefined ? String(initial.maxFires) : "",
    autoPauseAfter: initial.autoPauseAfter !== undefined ? String(initial.autoPauseAfter) : "",
    payloadText: initial.payload !== undefined ? JSON.stringify(initial.payload, null, 2) : "",
  };
}

function buildSchedule(state: FormState): { schedule?: TimerSchedule; error?: string } {
  const tz = state.timeZone.trim() || undefined;
  switch (state.mode) {
    case "at": {
      if (!state.atValue) return { error: "Укажите дату и время срабатывания." };
      const ms = new Date(state.atValue).getTime();
      if (!Number.isFinite(ms) || ms < 0) return { error: "Некорректная дата и время." };
      return { schedule: { kind: "at", at: Math.trunc(ms) } };
    }
    case "every": {
      const amount = Number(state.everyValue);
      if (!Number.isFinite(amount) || amount <= 0) return { error: "Интервал должен быть положительным числом." };
      const ms = Math.round(amount * UNIT_MS[state.everyUnit]);
      if (!Number.isInteger(ms) || ms <= 0) return { error: "Интервал должен быть не менее 1 мс." };
      return { schedule: { kind: "every", ms } };
    }
    case "daily": {
      if (!/^\d{2}:\d{2}$/.test(state.timeValue)) return { error: "Укажите время в формате ЧЧ:ММ." };
      return { schedule: { kind: "daily", time: state.timeValue, ...(tz ? { timeZone: tz } : {}) } };
    }
    case "weekly": {
      const expr = compileWeeklyCron(state.timeValue, state.weekDays);
      if (!expr) return { error: "Выберите хотя бы один день недели и укажите время." };
      return { schedule: { kind: "cron", expr, ...(tz ? { timeZone: tz } : {}) } };
    }
    case "cron": {
      const expr = state.cronExpr.trim();
      if (!expr) return { error: "Введите 5-полевое cron-выражение." };
      return { schedule: { kind: "cron", expr, ...(tz ? { timeZone: tz } : {}) } };
    }
  }
}

function parseOptionalPositiveInt(raw: string, label: string): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { error: `Поле «${label}» должно быть целым числом больше 0.` };
  }
  return { value: parsed };
}

function parseOptionalPayload(raw: string): { value?: Record<string, unknown>; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { error: "Payload должен быть корректным JSON-объектом." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: 'Payload должен быть JSON-объектом (например, {"kind": "sync"}).' };
  }
  return { value: parsed as Record<string, unknown> };
}

export interface TimerFormProps {
  readonly mode: "create" | "edit";
  readonly initial?: TimerEntity;
  readonly onSaved: () => void;
  readonly onCancel?: () => void;
}

export function TimerForm({ mode, initial, onSaved, onCancel }: TimerFormProps) {
  const client = useNiwa();
  const [state, setState] = useState<FormState>(() => initialFormState(initial));
  const [validationError, setValidationError] = useState<string | undefined>(undefined);
  const createAction = useAction<z.input<typeof timerCreate.input>, TimerEntity>(timerCreate.name);
  const updateAction = useAction<z.input<typeof timerUpdate.input>, TimerEntity>(timerUpdate.name);

  const built = useMemo(() => buildSchedule(state), [state]);
  const previewMaxFires = useMemo(() => parseOptionalPositiveInt(state.maxFires, "Макс. срабатываний"), [state.maxFires]);

  const rawPreviewInput = useMemo(() => {
    if (!built.schedule || previewMaxFires.error) return null;
    return {
      schedule: built.schedule,
      count: 5,
      ...(previewMaxFires.value === undefined ? {} : { maxFires: previewMaxFires.value }),
    };
  }, [built.schedule, previewMaxFires.error, previewMaxFires.value]);

  const [previewData, setPreviewData] = useState<PreviewOutput | null>(null);
  const [previewPending, setPreviewPending] = useState(false);
  const [previewError, setPreviewError] = useState<Error | null>(null);

  useEffect(() => {
    if (rawPreviewInput === null) {
      setPreviewData(null);
      setPreviewError(null);
      setPreviewPending(false);
      return;
    }
    let cancelled = false;
    const handle = setTimeout(() => {
      setPreviewPending(true);
      void client
        .call<PreviewOutput>(timerPreview.name, rawPreviewInput)
        .then((res) => {
          if (cancelled) return;
          setPreviewData(res);
          setPreviewError(null);
        })
        .catch((err) => {
          if (cancelled) return;
          setPreviewError(err instanceof Error ? err : new Error(String(err)));
        })
        .finally(() => {
          if (!cancelled) setPreviewPending(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [client, rawPreviewInput]);

  const tzOptions = useMemo(() => {
    const set = new Set(COMMON_TIMEZONES);
    try {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (localTz) set.add(localTz);
    } catch {
      // ignore
    }
    return [...set];
  }, []);

  const toggleDay = (dow: number) => {
    setState((prev) => {
      const exists = prev.weekDays.includes(dow);
      const nextDays = exists ? prev.weekDays.filter((d) => d !== dow) : [...prev.weekDays, dow];
      return { ...prev, weekDays: nextDays };
    });
  };

  const pending = createAction.pending || updateAction.pending;
  const mutationError = createAction.error ?? updateAction.error;
  const listId = mode === "create" ? "timer-tz-create" : `timer-tz-${String(initial?.name ?? "edit")}`;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;

    setValidationError(undefined);
    createAction.reset();
    updateAction.reset();

    if (mode === "create") {
      const trimmedName = state.name.trim();
      if (trimmedName && /\s/.test(trimmedName)) {
        setValidationError("Имя таймера не должно содержать пробелов.");
        return;
      }
    }

    const trimmedDesc = state.description.trim();
    if (trimmedDesc && (trimmedDesc.length < 3 || trimmedDesc.length > 60 || /[\r\n]/.test(trimmedDesc))) {
      setValidationError("Описание должно быть одной строкой длиной от 3 до 60 символов.");
      return;
    }

    if (!built.schedule) {
      setValidationError(built.error ?? "Проверьте расписание.");
      return;
    }

    const parsedMaxFires = parseOptionalPositiveInt(state.maxFires, "Макс. срабатываний");
    if (parsedMaxFires.error) {
      setValidationError(parsedMaxFires.error);
      return;
    }

    const parsedAutoPause = parseOptionalPositiveInt(state.autoPauseAfter, "Пауза после ошибок");
    if (parsedAutoPause.error) {
      setValidationError(parsedAutoPause.error);
      return;
    }

    const parsedPayload = parseOptionalPayload(state.payloadText);
    if (parsedPayload.error) {
      setValidationError(parsedPayload.error);
      return;
    }

    try {
      if (mode === "create") {
        const trimmedName = state.name.trim();
        await createAction.call({
          ...(trimmedName ? { name: trimmedName } : {}),
          ...(trimmedDesc ? { description: trimmedDesc } : {}),
          schedule: built.schedule,
          overlap: state.overlap,
          ...(parsedMaxFires.value === undefined ? {} : { maxFires: parsedMaxFires.value }),
          ...(parsedAutoPause.value === undefined ? {} : { autoPauseAfter: parsedAutoPause.value }),
          ...(parsedPayload.value === undefined ? {} : { payload: parsedPayload.value }),
        });
        setState(initialFormState());
        onSaved();
        return;
      }

      if (!initial) return;
      const prevDesc = isAutomaticDescription(initial.description) ? "" : (initial.description ?? "");
      const scheduleChanged = JSON.stringify(built.schedule) !== JSON.stringify(initial.schedule);
      const prevPayloadJson = initial.payload === undefined ? "" : JSON.stringify(initial.payload);
      const nextPayloadJson = parsedPayload.value === undefined ? "" : JSON.stringify(parsedPayload.value);

      await updateAction.call({
        name: String(initial.name),
        ...(trimmedDesc !== prevDesc ? { description: trimmedDesc ? trimmedDesc : null } : {}),
        ...(scheduleChanged ? { schedule: built.schedule } : {}),
        ...(state.overlap !== (initial.overlap ?? "parallel") ? { overlap: state.overlap } : {}),
        ...(parsedMaxFires.value !== initial.maxFires ? { maxFires: parsedMaxFires.value ?? null } : {}),
        ...(parsedAutoPause.value !== initial.autoPauseAfter
          ? { autoPauseAfter: parsedAutoPause.value ?? null }
          : {}),
        ...(nextPayloadJson !== prevPayloadJson ? { payload: parsedPayload.value ?? null } : {}),
      });
      onSaved();
    } catch {
      // surfaced via mutationError
    }
  };

  const showTimezone = state.mode === "daily" || state.mode === "weekly" || state.mode === "cron";
  const weeklyCompiled = state.mode === "weekly" ? compileWeeklyCron(state.timeValue, state.weekDays) : undefined;

  return (
    <form className="desk-form rounded-md border bg-card/60 p-4" onSubmit={(e) => void submit(e)}>
      <div className="grid gap-3 sm:grid-cols-2">
        {mode === "create" && (
          <label>
            Имя таймера (необязательно)
            <input
              type="text"
              value={state.name}
              onChange={(e) => setState((s) => ({ ...s, name: e.target.value }))}
              placeholder="Автогенерация tmr-…"
            />
          </label>
        )}
        <label className={mode === "edit" ? "sm:col-span-2" : undefined}>
          Описание (необязательно)
          <input
            type="text"
            value={state.description}
            onChange={(e) => setState((s) => ({ ...s, description: e.target.value }))}
            placeholder="Кратко, 3–60 символов"
            maxLength={60}
          />
        </label>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-sm text-muted-foreground">Расписание</span>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Тип расписания">
          {SCHEDULE_MODES.map(({ mode: itemMode, label }) => (
            <Button
              key={itemMode}
              type="button"
              size="sm"
              variant={state.mode === itemMode ? "default" : "outline"}
              onClick={() => setState((s) => ({ ...s, mode: itemMode }))}
            >
              {label}
            </Button>
          ))}
        </div>

        {state.mode === "at" && (
          <label className="max-w-xs">
            Дата и время (локальное)
            <input
              type="datetime-local"
              value={state.atValue}
              onChange={(e) => setState((s) => ({ ...s, atValue: e.target.value }))}
              required
            />
          </label>
        )}

        {state.mode === "every" && (
          <div className="flex flex-wrap items-end gap-2">
            <label className="w-28">
              Каждые
              <input
                type="number"
                min={1}
                step={1}
                value={state.everyValue}
                onChange={(e) => setState((s) => ({ ...s, everyValue: e.target.value }))}
                required
              />
            </label>
            <label className="w-40">
              Единица
              <select
                value={state.everyUnit}
                onChange={(e) => setState((s) => ({ ...s, everyUnit: e.target.value as IntervalUnit }))}
              >
                <option value="seconds">секунд</option>
                <option value="minutes">минут</option>
                <option value="hours">часов</option>
                <option value="days">дней</option>
              </select>
            </label>
          </div>
        )}

        {state.mode === "daily" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label>
              Время (ЧЧ:ММ)
              <input
                type="time"
                value={state.timeValue}
                onChange={(e) => setState((s) => ({ ...s, timeValue: e.target.value }))}
                required
              />
            </label>
            <label>
              Часовой пояс (IANA)
              <input
                type="text"
                list={listId}
                value={state.timeZone}
                onChange={(e) => setState((s) => ({ ...s, timeZone: e.target.value }))}
                placeholder="Время хоста (например, Europe/Moscow)"
              />
            </label>
          </div>
        )}

        {state.mode === "weekly" && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Дни недели">
              {WEEK_DAYS.map(({ dow, label }) => {
                const selected = state.weekDays.includes(dow);
                return (
                  <Button
                    key={dow}
                    type="button"
                    size="xs"
                    variant={selected ? "default" : "outline"}
                    aria-pressed={selected}
                    onClick={() => toggleDay(dow)}
                  >
                    {label}
                  </Button>
                );
              })}
              {weeklyCompiled && <code className="ml-1 text-xs text-muted-foreground">{weeklyCompiled}</code>}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                Время (ЧЧ:ММ)
                <input
                  type="time"
                  value={state.timeValue}
                  onChange={(e) => setState((s) => ({ ...s, timeValue: e.target.value }))}
                  required
                />
              </label>
              <label>
                Часовой пояс (IANA)
                <input
                  type="text"
                  list={listId}
                  value={state.timeZone}
                  onChange={(e) => setState((s) => ({ ...s, timeZone: e.target.value }))}
                  placeholder="Время хоста (например, Europe/Moscow)"
                />
              </label>
            </div>
          </div>
        )}

        {state.mode === "cron" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label>
              Выражение Cron (5 полей)
              <input
                type="text"
                value={state.cronExpr}
                onChange={(e) => setState((s) => ({ ...s, cronExpr: e.target.value }))}
                placeholder="0 9 * * 1-5"
                required
              />
            </label>
            <label>
              Часовой пояс (IANA)
              <input
                type="text"
                list={listId}
                value={state.timeZone}
                onChange={(e) => setState((s) => ({ ...s, timeZone: e.target.value }))}
                placeholder="Время хоста (например, UTC)"
              />
            </label>
          </div>
        )}

        {showTimezone && (
          <datalist id={listId}>
            {tzOptions.map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label>
          Наложение запусков
          <select
            value={state.overlap}
            onChange={(e) => setState((s) => ({ ...s, overlap: e.target.value as TimerOverlap }))}
          >
            <option value="skip">Пропускать наложение</option>
            <option value="parallel">Параллельно</option>
          </select>
        </label>
        <label>
          Макс. срабатываний
          <input
            type="number"
            min={1}
            step={1}
            value={state.maxFires}
            onChange={(e) => setState((s) => ({ ...s, maxFires: e.target.value }))}
            placeholder="Без ограничения"
          />
        </label>
        <label>
          Пауза после ошибок подряд
          <input
            type="number"
            min={1}
            step={1}
            value={state.autoPauseAfter}
            onChange={(e) => setState((s) => ({ ...s, autoPauseAfter: e.target.value }))}
            placeholder="Выключено"
          />
        </label>
      </div>

      <label>
        Payload (JSON-объект, необязательно)
        <textarea
          rows={3}
          value={state.payloadText}
          onChange={(e) => setState((s) => ({ ...s, payloadText: e.target.value }))}
          placeholder='{"kind": "sync"}'
          className="font-mono text-xs"
        />
      </label>

      <div className="rounded-md border bg-background/60 px-3 py-2 text-xs">
        <p className="font-medium text-muted-foreground">Ближайшие 5 срабатываний</p>
        {rawPreviewInput === null ? (
          <p className="mt-1 text-muted-foreground">{built.error ?? previewMaxFires.error ?? "Укажите расписание."}</p>
        ) : previewPending && previewData === null ? (
          <p className="mt-1 text-muted-foreground" role="status">
            Рассчитываю расписание…
          </p>
        ) : previewError !== null ? (
          <p className="mt-1 text-destructive" role="alert">
            {previewError.message}
          </p>
        ) : !previewData || previewData.times.length === 0 ? (
          <p className="mt-1 text-muted-foreground">Предстоящих срабатываний нет.</p>
        ) : (
          <>
            <ol className="mt-1 list-decimal space-y-0.5 pl-4 tabular-nums">
              {previewData.times.map((at, index) => (
                <li key={`${String(at)}-${String(index)}`}>
                  <time dateTime={new Date(at).toISOString()}>{previewDateTime.format(at)}</time>
                </li>
              ))}
            </ol>
            {previewData.exhausted && (
              <p className="mt-1 text-muted-foreground">Расписание завершится после последнего срабатывания.</p>
            )}
          </>
        )}
      </div>

      {(validationError || mutationError) && (
        <p role="alert" className={cn("text-sm text-destructive")}>
          {validationError ?? mutationError?.message}
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Сохраняю…" : mode === "create" ? "Создать таймер" : "Сохранить"}
        </Button>
        {onCancel && (
          <Button type="button" size="sm" variant="outline" onClick={onCancel} disabled={pending}>
            Отмена
          </Button>
        )}
      </div>
    </form>
  );
}
