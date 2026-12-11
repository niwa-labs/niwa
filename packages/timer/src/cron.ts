/**
 * Zero-dependency 5-field cron parser and DST-safe IANA timezone scheduler.
 *
 * Supports standard Vixie 5-field cron expressions (`minute hour dom month dow`):
 * - wildcards (`*`), lists (`1,15`), ranges (`1-5`), steps (`*\/15`, `1-10/2`, `5/15`)
 * - case-insensitive month names (`JAN`..`DEC`) and weekday names (`SUN`..`SAT`, `0` and `7` both Sunday)
 * - standard Vixie DOM + DOW union semantics when both fields are restricted (neither is `*`)
 * - optional IANA time zones validated via `Intl.DateTimeFormat` (defaulting to host local time)
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_SEARCH_YEARS = 5;
const MAX_FORMATTER_CACHE = 64;

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

interface FieldSpec {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: Readonly<Record<string, number>>;
  readonly isDow?: boolean;
}

const MINUTE_FIELD: FieldSpec = { name: "minute", min: 0, max: 59 };
const HOUR_FIELD: FieldSpec = { name: "hour", min: 0, max: 23 };
const DOM_FIELD: FieldSpec = { name: "day-of-month", min: 1, max: 31 };
const MONTH_FIELD: FieldSpec = { name: "month", min: 1, max: 12, names: MONTH_NAMES };
const DOW_FIELD: FieldSpec = { name: "day-of-week", min: 0, max: 7, names: DOW_NAMES, isDow: true };

/** A parsed, validated 5-field cron schedule. */
export interface ParsedCron {
  /** Normalized single-space-separated 5-field expression. */
  readonly expr: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly doms: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly dows: ReadonlySet<number>;
  /** True when the day-of-month field was literally `*`. */
  readonly domWildcard: boolean;
  /** True when the day-of-week field was literally `*`. */
  readonly dowWildcard: boolean;
}

interface ZonedParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly dow: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter !== undefined) return formatter;
  formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  if (formatters.size >= MAX_FORMATTER_CACHE) {
    const oldest = formatters.keys().next().value;
    if (oldest !== undefined) formatters.delete(oldest);
  }
  formatters.set(timeZone, formatter);
  return formatter;
}

/**
 * Validate an IANA time zone identifier via `Intl.DateTimeFormat`.
 *
 * @throws {RangeError} when `tz` is empty, has surrounding whitespace, or is not recognized.
 */
export function validateTimeZone(tz: string): string {
  if (typeof tz !== "string" || tz.length === 0 || tz.trim() !== tz) {
    throw new RangeError(`invalid IANA time zone: ${JSON.stringify(tz)}`);
  }
  try {
    getFormatter(tz);
  } catch {
    throw new RangeError(`invalid IANA time zone: ${JSON.stringify(tz)}`);
  }
  return tz;
}

/** Validate and parse a 24-hour `"HH:MM"` time of day. */
export function parseTimeOfDay(time: string): string {
  if (typeof time !== "string" || !/^\d{2}:\d{2}$/.test(time)) {
    throw new TypeError(`a time of day must be "HH:MM", got ${JSON.stringify(time)}`);
  }
  const [hours, minutes] = time.split(":").map(Number);
  if (hours === undefined || minutes === undefined || hours > 23 || minutes > 59) {
    throw new TypeError(`a time of day must be "HH:MM" in 24 hours, got ${JSON.stringify(time)}`);
  }
  return time;
}

function parseAtom(token: string, field: FieldSpec): number {
  if (token.length === 0) {
    throw new RangeError(`cron ${field.name} field has an empty value`);
  }
  const upper = token.toUpperCase();
  if (field.names !== undefined && Object.hasOwn(field.names, upper)) {
    return field.names[upper]!;
  }
  if (!/^\d+$/.test(token)) {
    throw new RangeError(`invalid ${field.name} value ${JSON.stringify(token)} in cron expression`);
  }
  const value = Number(token);
  if (!Number.isInteger(value) || value < field.min || value > field.max) {
    throw new RangeError(
      `cron ${field.name} value ${String(value)} is out of range (${String(field.min)}..${String(field.max)})`,
    );
  }
  return value;
}

function parseField(raw: string, field: FieldSpec): ReadonlySet<number> {
  if (raw.length === 0) {
    throw new RangeError(`cron ${field.name} field must not be empty`);
  }
  const values = new Set<number>();
  const addValue = (v: number): void => {
    values.add(field.isDow && v === 7 ? 0 : v);
  };

  for (const part of raw.split(",")) {
    if (part.length === 0) {
      throw new RangeError(`cron ${field.name} field ${JSON.stringify(raw)} contains an empty list item`);
    }
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new RangeError(`cron ${field.name} field ${JSON.stringify(part)} has too many "/" separators`);
    }
    const [base = "", stepStr] = slashParts;
    if (base.length === 0) {
      throw new RangeError(`cron ${field.name} field ${JSON.stringify(part)} is missing a range before "/"`);
    }
    let step = 1;
    if (stepStr !== undefined) {
      if (!/^\d+$/.test(stepStr)) {
        throw new RangeError(`cron ${field.name} step ${JSON.stringify(stepStr)} must be a positive integer`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new RangeError(`cron ${field.name} step must be >= 1, got ${JSON.stringify(stepStr)}`);
      }
    }

    if (base === "*") {
      const upper = field.isDow ? 6 : field.max;
      for (let v = field.min; v <= upper; v += step) addValue(v);
      continue;
    }

    if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2 || rangeParts[0] === "" || rangeParts[1] === "") {
        throw new RangeError(`invalid ${field.name} range ${JSON.stringify(base)} in cron expression`);
      }
      const [startTok = "", endTok = ""] = rangeParts;
      const start = parseAtom(startTok, field);
      let end = parseAtom(endTok, field);
      // Allow FRI-SUN / SAT-SUN / 5-7 where Sunday is the upper bound of the week.
      if (field.isDow && start > 0 && (endTok.toUpperCase() === "SUN" || end === 7)) {
        end = 7;
      }
      if (start > end) {
        throw new RangeError(`cron ${field.name} range ${JSON.stringify(base)} is reversed`);
      }
      for (let v = start; v <= end; v += step) addValue(v);
      continue;
    }

    const single = parseAtom(base, field);
    if (stepStr === undefined) {
      addValue(single);
    } else {
      const startVal = field.isDow && single === 7 ? 0 : single;
      const upper = field.isDow ? 6 : field.max;
      for (let v = startVal; v <= upper; v += step) addValue(v);
    }
  }

  if (values.size === 0) {
    throw new RangeError(`cron ${field.name} field ${JSON.stringify(raw)} matches no values`);
  }
  return values;
}

/**
 * Parse and validate a standard 5-field cron expression (`minute hour dom month dow`).
 *
 * @throws {RangeError} when the expression does not have 5 valid fields.
 */
export function parseCron(expr: string): ParsedCron {
  if (typeof expr !== "string") {
    throw new TypeError(`cron expression must be a string, got ${typeof expr}`);
  }
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    throw new RangeError("cron expression must not be empty");
  }
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new RangeError(
      `cron expression must have exactly 5 fields (minute hour dom month dow), got ${String(fields.length)}: ${JSON.stringify(expr)}`,
    );
  }
  const [minStr = "", hourStr = "", domStr = "", monthStr = "", dowStr = ""] = fields;
  return {
    expr: fields.join(" "),
    minutes: parseField(minStr, MINUTE_FIELD),
    hours: parseField(hourStr, HOUR_FIELD),
    doms: parseField(domStr, DOM_FIELD),
    months: parseField(monthStr, MONTH_FIELD),
    dows: parseField(dowStr, DOW_FIELD),
    domWildcard: domStr === "*",
    dowWildcard: dowStr === "*",
  };
}

function getZonedParts(ms: number, timeZone?: string): ZonedParts {
  if (timeZone === undefined) {
    const d = new Date(ms);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      dow: d.getDay(),
    };
  }
  const parts = getFormatter(timeZone).formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, hour, minute, second, dow };
}

/** Offset in ms such that `wallAsUtc = epochSec + offset`. */
function offsetAt(ms: number, timeZone?: string): number {
  const epochSec = Math.floor(ms / 1000) * 1000;
  const p = getZonedParts(epochSec, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - epochSec;
}

function compareDate(p: ZonedParts, year: number, month: number, day: number): number {
  if (p.year !== year) return p.year - year;
  if (p.month !== month) return p.month - month;
  return p.day - day;
}

/**
 * Earliest whole-minute epoch ms whose local date in `timeZone` is `>= (year, month, day)`.
 * Handles normal midnights, midnight spring-forward gaps, and midnight fall-back overlaps.
 */
function startOfZonedDay(year: number, month: number, day: number, timeZone?: string): number {
  const guess = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const o0 = offsetAt(guess, timeZone);
  const t0 = guess - o0;
  const oBefore = offsetAt(t0 - 3 * HOUR_MS, timeZone);
  const oAfter = offsetAt(t0 + 3 * HOUR_MS, timeZone);
  const candidates = [...new Set([guess - oBefore, guess - o0, guess - oAfter])]
    .map((t) => Math.floor(t / MINUTE_MS) * MINUTE_MS)
    .sort((a, b) => a - b);

  let chosen: number | undefined;
  for (const candidate of candidates) {
    if (compareDate(getZonedParts(candidate, timeZone), year, month, day) >= 0) {
      chosen = candidate;
      break;
    }
  }
  if (chosen === undefined) {
    chosen = (candidates.at(-1) ?? t0) + HOUR_MS;
    while (compareDate(getZonedParts(chosen, timeZone), year, month, day) < 0) {
      chosen += HOUR_MS;
    }
  }
  // Ensure we never overshoot the true first minute of the day even for extreme transitions.
  while (compareDate(getZonedParts(chosen - MINUTE_MS, timeZone), year, month, day) >= 0) {
    chosen -= MINUTE_MS;
  }
  return chosen;
}

/**
 * Resolve wall-clock `(year, month, day, hour, minute)` in an explicit IANA `timeZone`.
 * - Normal time: exact epoch.
 * - Fall-back overlap: earliest occurrence (so daily timers fire once per calendar day).
 * - Spring-forward gap: shifts forward by the pre-DST offset (matching `Date.setHours`).
 */
function wallTimeInZone(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const o0 = offsetAt(guess, timeZone);
  const t0 = guess - o0;
  const oBefore = offsetAt(t0 - 3 * HOUR_MS, timeZone);
  const oAfter = offsetAt(t0 + 3 * HOUR_MS, timeZone);
  const candidates = [...new Set([guess - oBefore, guess - o0, guess - oAfter])].sort((a, b) => a - b);

  for (const candidate of candidates) {
    const p = getZonedParts(candidate, timeZone);
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      return candidate;
    }
  }
  // Non-existent wall time during spring-forward gap: shift forward using pre-DST offset.
  return guess - oBefore;
}

/**
 * Compute the next epoch ms strictly `> fromMs` for a daily `"HH:MM"` schedule.
 * Falls back to native local-time `Date` logic when `timeZone` is omitted.
 */
export function nextTimeOfDayInZone(time: string, fromMs: number, timeZone?: string): number {
  parseTimeOfDay(time);
  if (!Number.isFinite(fromMs)) {
    throw new TypeError(`fromMs must be a finite number, got ${String(fromMs)}`);
  }
  const [hours = 0, minutes = 0] = time.split(":").map(Number);

  if (timeZone === undefined) {
    const day = new Date(fromMs);
    day.setHours(hours, minutes, 0, 0);
    if (day.getTime() <= fromMs) {
      day.setDate(day.getDate() + 1);
      // Set hours again so a day whose clock change shifted this hour does not carry to the next day.
      day.setHours(hours, minutes, 0, 0);
    }
    return day.getTime();
  }

  validateTimeZone(timeZone);
  const p = getZonedParts(fromMs, timeZone);
  const dueToday = wallTimeInZone(p.year, p.month, p.day, hours, minutes, timeZone);
  if (dueToday > fromMs) return dueToday;

  const tomorrow = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return wallTimeInZone(
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    hours,
    minutes,
    timeZone,
  );
}

function dayMatches(parsed: ParsedCron, day: number, dow: number): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (!parsed.domWildcard && parsed.dowWildcard) return parsed.doms.has(day);
  if (parsed.domWildcard && !parsed.dowWildcard) return parsed.dows.has(dow);
  // Standard Vixie cron: when both DOM and DOW are restricted, match if EITHER matches.
  return parsed.doms.has(day) || parsed.dows.has(dow);
}

function nextGreater(values: ReadonlySet<number>, current: number): number | undefined {
  let best: number | undefined;
  for (const v of values) {
    if (v > current && (best === undefined || v < best)) best = v;
  }
  return best;
}

function minOf(values: ReadonlySet<number>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const v of values) {
    if (v < best) best = v;
  }
  return best;
}

/**
 * Compute the next epoch ms strictly `> afterMs` matching `parsedCron` in `timeZone`
 * (or host local time when omitted), searching up to 5 years ahead.
 *
 * Returns `undefined` when no valid calendar moment matches within 5 years (e.g., Feb 30).
 */
export function nextCronDue(
  parsedCron: ParsedCron | string,
  afterMs: number,
  timeZone?: string,
): number | undefined {
  if (!Number.isFinite(afterMs)) {
    throw new TypeError(`afterMs must be a finite number, got ${String(afterMs)}`);
  }
  const parsed = typeof parsedCron === "string" ? parseCron(parsedCron) : parsedCron;
  if (timeZone !== undefined) validateTimeZone(timeZone);

  const firstMonth = minOf(parsed.months);
  let cursor = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const limit = afterMs + MAX_SEARCH_YEARS * 366 * DAY_MS;

  while (cursor <= limit) {
    const p = getZonedParts(cursor, timeZone);

    if (!parsed.months.has(p.month)) {
      const nextMonth = nextGreater(parsed.months, p.month);
      const targetYear = nextMonth === undefined ? p.year + 1 : p.year;
      const targetMonth = nextMonth ?? firstMonth;
      const target = startOfZonedDay(targetYear, targetMonth, 1, timeZone);
      cursor = target > cursor ? target : cursor + MINUTE_MS;
      continue;
    }

    if (!dayMatches(parsed, p.day, p.dow)) {
      const nextDay = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      const target = startOfZonedDay(
        nextDay.getUTCFullYear(),
        nextDay.getUTCMonth() + 1,
        nextDay.getUTCDate(),
        timeZone,
      );
      cursor = target > cursor ? target : cursor + MINUTE_MS;
      continue;
    }

    if (!parsed.hours.has(p.hour)) {
      const step = (60 - p.minute) * MINUTE_MS;
      if (offsetAt(cursor, timeZone) === offsetAt(cursor + step - MINUTE_MS, timeZone)) {
        cursor += step;
      } else {
        cursor += MINUTE_MS;
      }
      continue;
    }

    if (!parsed.minutes.has(p.minute)) {
      const nextMin = nextGreater(parsed.minutes, p.minute);
      if (nextMin !== undefined) {
        const step = (nextMin - p.minute) * MINUTE_MS;
        if (offsetAt(cursor, timeZone) === offsetAt(cursor + step, timeZone)) {
          cursor += step;
        } else {
          cursor += MINUTE_MS;
        }
      } else {
        const step = (60 - p.minute) * MINUTE_MS;
        if (offsetAt(cursor, timeZone) === offsetAt(cursor + step - MINUTE_MS, timeZone)) {
          cursor += step;
        } else {
          cursor += MINUTE_MS;
        }
      }
      continue;
    }

    return cursor;
  }

  return undefined;
}

/** Schedule shape accepted by `previewSchedule` (matches `TimerSchedule` in `records.ts`). */
export type PreviewScheduleInput =
  | { readonly kind: "every"; readonly ms: number }
  | { readonly kind: "at"; readonly at: number }
  | { readonly kind: "daily"; readonly time: string; readonly timeZone?: string }
  | { readonly kind: "cron"; readonly expr: string; readonly timeZone?: string };

/** Options for computing upcoming fire timestamps with `previewSchedule`. */
export interface PreviewScheduleOptions {
  /** Starting epoch ms (defaults to `Date.now()`). */
  readonly from?: number;
  /** Maximum number of upcoming fire timestamps to compute (defaults to 5). */
  readonly count?: number;
  /** Optional expiration epoch ms deadline; no occurrence strictly after `expiresAt` is returned. */
  readonly expiresAt?: number;
  /** Optional firing cap; at most `maxFires` total occurrences are returned. */
  readonly maxFires?: number;
}

/** Result of `previewSchedule`: upcoming timestamps in ascending order and whether the schedule ends after them. */
export interface PreviewScheduleResult {
  readonly times: number[];
  readonly exhausted: boolean;
}

/**
 * Compute upcoming fire timestamps for any `TimerSchedule` using the exact same DST-safe
 * scheduling logic as live timers.
 */
export function previewSchedule(
  schedule: PreviewScheduleInput,
  opts: PreviewScheduleOptions = {},
): PreviewScheduleResult {
  const from = opts.from ?? Date.now();
  if (!Number.isFinite(from)) {
    throw new TypeError(`from must be a finite number, got ${String(from)}`);
  }
  const count = opts.count ?? 5;
  if (!Number.isInteger(count) || count <= 0) {
    throw new RangeError(`count must be a positive integer, got ${String(count)}`);
  }
  const expiresAt = opts.expiresAt;
  if (expiresAt !== undefined && !Number.isFinite(expiresAt)) {
    throw new TypeError(`expiresAt must be a finite number, got ${String(expiresAt)}`);
  }
  const maxFires = opts.maxFires;
  if (maxFires !== undefined && (!Number.isInteger(maxFires) || maxFires <= 0)) {
    throw new RangeError(`maxFires must be a positive integer, got ${String(maxFires)}`);
  }

  let parsedCron: ParsedCron | undefined;
  switch (schedule.kind) {
    case "every":
      if (!Number.isInteger(schedule.ms) || schedule.ms <= 0) {
        throw new TypeError(
          `a timer period must be a positive whole number of milliseconds, got ${String(schedule.ms)}`,
        );
      }
      break;
    case "at":
      if (!Number.isInteger(schedule.at) || schedule.at < 0) {
        throw new TypeError(`timestamp must be a non-negative integer of milliseconds, got ${String(schedule.at)}`);
      }
      break;
    case "daily":
      parseTimeOfDay(schedule.time);
      if (schedule.timeZone !== undefined) validateTimeZone(schedule.timeZone);
      break;
    case "cron":
      parsedCron = parseCron(schedule.expr);
      if (schedule.timeZone !== undefined) validateTimeZone(schedule.timeZone);
      break;
  }

  if (schedule.kind === "at") {
    const due = schedule.at;
    if (due < from || (expiresAt !== undefined && due > expiresAt)) {
      return { times: [], exhausted: true };
    }
    return { times: [due], exhausted: true };
  }

  const limit = maxFires === undefined ? count : Math.min(count, maxFires);
  const nextAfter = (cursor: number): number | undefined => {
    switch (schedule.kind) {
      case "every":
        return cursor + schedule.ms;
      case "daily":
        return nextTimeOfDayInZone(schedule.time, cursor, schedule.timeZone);
      case "cron":
        return nextCronDue(parsedCron!, cursor, schedule.timeZone);
    }
  };

  const times: number[] = [];
  let cursor = from;
  let exhausted = false;

  while (times.length < limit) {
    const next = nextAfter(cursor);
    if (next === undefined || (expiresAt !== undefined && next > expiresAt)) {
      exhausted = true;
      break;
    }
    times.push(next);
    cursor = next;
  }

  if (!exhausted) {
    if (maxFires !== undefined && times.length >= maxFires) {
      exhausted = true;
    } else {
      const peek = nextAfter(cursor);
      if (peek === undefined || (expiresAt !== undefined && peek > expiresAt)) {
        exhausted = true;
      }
    }
  }

  return { times, exhausted };
}
