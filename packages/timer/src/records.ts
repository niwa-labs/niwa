/**
 * The records and action references of the timer module.
 *
 * A firing is an external input: it starts its own chain, and the root of that chain is the
 * firing itself. What the record carries is enough to say which timer fired, when it was due
 * and when it was written — plus optional payload, firing counter, and owner principal for
 * dynamic timers.
 */

import { EntityDescription, actionRef, idSchema, principalSchema, queryOf, record } from "@niwa-labs/core";
import type { TypeQuery } from "@niwa-labs/core";
import { TIMER_OFFER, trigger } from "@niwa-labs/plugin";
import type { TimerDef, Trigger } from "@niwa-labs/plugin";
import { z } from "zod";

import { parseCron, validateTimeZone } from "./cron.ts";

/** The name of a timer: its author gives it, and it becomes part of the seed of its firings. */
export const TimerId = z
  .string()
  .regex(/^\S+$/, "a timer id must be a non-empty string without whitespace")
  .brand<"TimerId">();
export type TimerId = z.infer<typeof TimerId>;

/**
 * The id of a timer. Constructed only here.
 *
 * @throws when the id is empty or has whitespace.
 */
export function timerId(value: string): TimerId {
  const parsed = TimerId.safeParse(value);
  if (!parsed.success) {
    throw new TypeError(`a timer id must be a non-empty string without whitespace, got ${JSON.stringify(value)}`);
  }
  return parsed.data;
}

/** Policy for dues missed while the host was down. */
export const TimerMissedRule = z.enum(["once", "skip"]);

/** Explicit lifecycle status of a timer. */
export const TimerStatus = z.enum(["active", "paused", "error_paused", "completed", "expired"]);
export type TimerStatus = z.infer<typeof TimerStatus>;

/** Overlap handling when a scheduled firing arrives while an earlier triggered workflow run is unfinished. */
export const TimerOverlap = z.enum(["parallel", "skip"]);
export type TimerOverlap = z.infer<typeof TimerOverlap>;

/** Whether a firing came from the schedule or an explicit manual `timer.trigger` call. */
export const TimerTriggerSource = z.enum(["scheduled", "manual"]);
export type TimerTriggerSource = z.infer<typeof TimerTriggerSource>;

/** Why a scheduled firing was skipped instead of emitting `timer.fired`. */
export const TimerSkipReason = z.enum(["overlap", "paused", "error_paused"]);
export type TimerSkipReason = z.infer<typeof TimerSkipReason>;

/** Why a dynamic timer was paused. */
export const TimerPauseReason = z.enum(["manual", "error_paused"]);
export type TimerPauseReason = z.infer<typeof TimerPauseReason>;

/** Structured JSON object payload attached to a dynamic timer and delivered in `timer.fired`. */
export const TimerPayload = z.record(z.string(), z.unknown());
export type TimerPayload = Record<string, unknown>;

/**
 * A timer fired.
 *
 * `timer` is the id of the timer, `due` the moment it was due (milliseconds since the epoch),
 * and `at` the moment the firing was written. Dynamic timers may additionally carry `payload`,
 * `fireCount`, `owner`, `triggerSource`, and `requestKey`.
 */
export const TimerFired = record(
  "timer.fired",
  z.object({
    /** The id of the timer that fired. */
    timer: z.string(),
    /** When the timer was due, in milliseconds since the epoch. */
    due: z.number(),
    /** When the firing was written, in milliseconds since the epoch. */
    at: z.number(),
    /** Optional structured JSON object payload attached to a dynamic timer. */
    payload: TimerPayload.optional(),
    /** 1-based firing sequence number for scheduled firings of dynamic timers. */
    fireCount: z.number().int().positive().optional(),
    /** Principal that owns a dynamic timer. */
    owner: principalSchema.optional(),
    /** Source of this firing (`"manual"` for `timer.trigger`; omitted or `"scheduled"` for scheduled ticks). */
    triggerSource: TimerTriggerSource.optional(),
    /** Optional caller-provided idempotency key for manual triggers. */
    requestKey: z.string().min(1).optional(),
  }),
);

/** The data of a firing: which timer, when it was due, when it was written, and optional dynamic metadata. */
export type TimerFiredData = z.infer<typeof TimerFired.schema>;

/**
 * A scheduled firing was skipped (for example, because `overlap: "skip"` detected an unfinished run).
 */
export const TimerSkipped = record(
  "timer.skipped",
  z.object({
    /** The id of the timer whose scheduled due was skipped. */
    timer: z.string(),
    /** The scheduled due timestamp that was skipped, in milliseconds since the epoch. */
    due: z.number(),
    /** When the skip record was written, in milliseconds since the epoch. */
    at: z.number(),
    /** Why the firing was skipped. */
    reason: TimerSkipReason,
    /** The unfinished workflow run that caused an `"overlap"` skip, when applicable. */
    activeRun: z.string().min(1).optional(),
  }),
);
export type TimerSkippedData = z.infer<typeof TimerSkipped.schema>;

/** The firings of one timer: the query a trigger, a wait and a read of the history share. */
export function timerFiredQuery(timer: TimerId): TypeQuery<TimerFiredData> {
  return queryOf(TimerFired, { timer });
}

/**
 * A trigger: the firings of one timer.
 *
 * It is the type "timer.fired" with the filter `{ timer }`. A handler registered for it is woken by
 * the firings of that timer and by no others, and the timers plugin is named as the one that writes them.
 */
export interface TimerTrigger extends Trigger<TimerFiredData> {
  /** The id of the timer this trigger watches. */
  readonly timer: TimerId;
  /** The schedule of the timer, when the trigger declares one. */
  readonly def?: TimerDef;
}

/**
 * A trigger that carries the schedule of its timer: what `every`, `at`, `daily` and `cron` make.
 * A plugin that subscribes to it offers the timer (`TIMER_OFFER`), so the timers plugin schedules it.
 */
export interface ScheduledTimerTrigger extends TimerTrigger {
  readonly def: TimerDef;
}

/** What a timer's author may add to the schedule: the id the timer is named by, and a description of it. */
export interface TimerOptions {
  readonly id?: string;
  readonly description?: string;
}

/** Options for wall-clock schedules (`daily` and `cron`) that accept an optional IANA time zone. */
export interface ZonedTimerOptions extends TimerOptions {
  readonly timeZone?: string;
}

/** A trigger over one timer, with the schedule it declares and the offer of it. */
export function timerTriggerOf(id: TimerId, def: TimerDef): ScheduledTimerTrigger;
export function timerTriggerOf(id: TimerId, def: undefined): TimerTrigger;
export function timerTriggerOf(id: TimerId, def: TimerDef | undefined): TimerTrigger {
  const base = trigger(TimerFired, {
    name: `timer.fired:${id}`,
    filter: timerFiredQuery(id).filter ?? {},
    provider: "timers",
    ...(def === undefined ? {} : { offer: { key: TIMER_OFFER, value: def } }),
  });
  return { ...base, timer: id, ...(def === undefined ? {} : { def }) };
}

/**
 * The trigger of a timer that fires on a 5-field cron schedule (`minute hour dom month dow`),
 * optionally evaluated in an IANA time zone (defaults to host local time).
 */
export function cron(expr: string, options: ZonedTimerOptions = {}): ScheduledTimerTrigger {
  const parsed = parseCron(expr);
  const tz = options.timeZone === undefined ? undefined : validateTimeZone(options.timeZone);
  const slug = parsed.expr.replace(/\s+/g, "_");
  const defaultId = tz === undefined ? `cron:${slug}` : `cron:${slug}@${tz}`;
  const key = timerId(options.id ?? defaultId);
  return timerTriggerOf(key, {
    id: key,
    cron: parsed.expr,
    ...(tz === undefined ? {} : { timeZone: tz }),
    ...(options.description === undefined ? {} : { description: options.description }),
  });
}

/** The schema of a sleep key as the data of a record carries it: a non-empty string without whitespace. */
const SleepKeyText = z.string().regex(/^\S+$/, "a sleep key must be a non-empty string without whitespace");

/**
 * The key of one sleep: the invocation and the sleeping place.
 *
 * Branded: a bare string is not accepted where a sleep key is expected.
 */
export type SleepKey = string & { readonly __brand: "SleepKey" };

/**
 * The key of one sleep. Constructed only here.
 *
 * It becomes part of a record id, so it must be a non-empty string without whitespace.
 *
 * @throws when the key cannot be part of a record id.
 */
export function sleepKey(value: string): SleepKey {
  const parsed = readSleepKey(value);
  if (parsed === undefined) {
    throw new TypeError(`a sleep key must be a non-empty string without whitespace, got ${JSON.stringify(value)}`);
  }
  return parsed;
}

/** A sleep key, or undefined when what a record carries cannot be one. */
export function readSleepKey(value: unknown): SleepKey | undefined {
  const parsed = SleepKeyText.safeParse(value);
  return parsed.success ? (parsed.data as SleepKey) : undefined;
}

/**
 * A handler asked to sleep until a moment.
 *
 * The request says when the sleep ends (`at`) and which sleeping place asked for it (`key`).
 * The key is written by the handler that sleeps, so the wake that ends the sleep is addressed
 * to that one place.
 */
export const SleepRequested = record(
  "timer.sleep.requested",
  z.object({
    /** When the sleep ends, in milliseconds since the epoch. */
    at: z.number(),
    /** The key of the sleeping place the wake is addressed to. */
    key: SleepKeyText,
  }),
);

/** The data of a sleep request: when the sleep ends and the key of the sleeping place. */
export type SleepRequestedData = z.infer<typeof SleepRequested.schema>;

/**
 * Ask the timers for the wake of a sleeping place at a moment: the command whose fact is a
 * `timer.sleep.requested` record. A sleep is asked for by calling it as a step, so the request is
 * the timers' own record and a replay does not ask again.
 */
export const timerSleepRequest = actionRef("timer.sleep.request", {
  description: "Ask for the wake of a sleeping place at a moment, in milliseconds since the epoch.",
  input: SleepRequested.schema,
  output: z.object({}),
  internal: true,
});

/**
 * A sleep ended.
 *
 * The wake is addressed to one sleeping place, so the record carries the key of that place and
 * nothing else: the moment it was written is the moment the sleep ended.
 */
export const TimerSlept = record(
  "timer.slept",
  z.object({
    /** The key of the sleeping place that is woken. */
    key: SleepKeyText,
  }),
);

/** The data of a sleep that ended: the key of the sleeping place. */
export type TimerSleptData = z.infer<typeof TimerSlept.schema>;

const DAY_MS = 24 * 3_600_000;

/** A moment as a person reads a clock, in local time: the time, and the day when it is more than a day away. */
export function clockOf(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const time = date.toTimeString().slice(0, 8);
  if (at - now < DAY_MS) return time;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${time}`;
}

/** How a timer says when it fires. */
export const TimerSchedule = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("every"), ms: z.number() }),
  z.object({ kind: z.literal("at"), at: z.number() }),
  z.object({ kind: z.literal("daily"), time: z.string(), timeZone: z.string().min(1).optional() }),
  z.object({ kind: z.literal("cron"), expr: z.string().min(1), timeZone: z.string().min(1).optional() }),
]);
export type TimerSchedule = z.infer<typeof TimerSchedule>;

/** A dynamic timer was created. */
export const TimerCreated = record(
  "timer.created",
  z.object({
    name: TimerId,
    description: EntityDescription.optional(),
    schedule: TimerSchedule,
    missed: TimerMissedRule.optional(),
    overlap: TimerOverlap.optional(),
    autoPauseAfter: z.number().int().positive().optional(),
    maxFires: z.number().int().positive().optional(),
    expiresAt: z.number().optional(),
    payload: TimerPayload.optional(),
    owner: principalSchema.optional(),
    at: z.number(),
  }),
);
export type TimerCreatedData = z.infer<typeof TimerCreated.schema>;

/** A dynamic timer was updated. */
export const TimerUpdated = record(
  "timer.updated",
  z.object({
    name: TimerId,
    description: EntityDescription.nullable().optional(),
    schedule: TimerSchedule.optional(),
    missed: TimerMissedRule.optional(),
    overlap: TimerOverlap.optional(),
    autoPauseAfter: z.number().int().positive().nullable().optional(),
    maxFires: z.number().int().positive().nullable().optional(),
    expiresAt: z.number().nullable().optional(),
    payload: TimerPayload.nullable().optional(),
    at: z.number(),
  }),
);
export type TimerUpdatedData = z.infer<typeof TimerUpdated.schema>;

/** A dynamic timer was paused or resumed. */
export const TimerPaused = record(
  "timer.paused",
  z.object({
    name: TimerId,
    paused: z.boolean(),
    reason: TimerPauseReason.optional(),
    at: z.number(),
  }),
);
export type TimerPausedData = z.infer<typeof TimerPaused.schema>;

/** A dynamic timer was removed. */
export const TimerRemoved = record(
  "timer.removed",
  z.object({
    name: TimerId,
    at: z.number(),
  }),
);
export type TimerRemovedData = z.infer<typeof TimerRemoved.schema>;

/** One pending durable sleep awaiting its wake timestamp. */
export const PendingSleep = z.object({
  key: z.string().min(1),
  at: z.number(),
  run: z.string().min(1).optional(),
  target: z.string().min(1).optional(),
});
export type PendingSleep = z.infer<typeof PendingSleep>;

/** One timer as `timer.list` and `timer.get` show it. */
export const TimerEntity = z.object({
  /** The author's name for the timer: what the firings carry and what `timer.get` takes. */
  name: TimerId,
  /** Author-supplied description (omitted in summary when auto-generated from schedule). */
  description: EntityDescription.optional(),
  schedule: TimerSchedule,
  /** What the timer does with the dues missed while the host was down (defaults to `"once"`, omitted in summary). */
  missed: TimerMissedRule.optional(),
  /** The next moment the timer is due, in milliseconds since the epoch; null when it is done or paused. */
  nextDue: z.number().nullable(),
  /** Explicit lifecycle status of the timer. */
  status: TimerStatus,
  /** The firing with the latest due (omitted in summary when never fired; explicit `null` with `detail: "full"`). */
  lastFiring: idSchema("firing").nullable().optional(),
  /** Whether the timer is statically configured at host boot or created dynamically at runtime. */
  source: z.enum(["static", "dynamic"]).optional(),
  /** Monotonic schedule generation starting at 1, incremented on schedule updates or recreation after removal. */
  generation: z.number().int().positive().optional(),
  /** Present and true when a dynamic timer is currently paused (manually or due to consecutive errors). */
  paused: z.literal(true).optional(),
  /** Overlap handling for scheduled firings when an earlier workflow run is still unfinished. */
  overlap: TimerOverlap.optional(),
  /** Consecutive failed workflow runs threshold before auto-pausing as `"error_paused"`. */
  autoPauseAfter: z.number().int().positive().optional(),
  /** Current count of consecutive failed workflow runs triggered by this timer. */
  consecutiveFailures: z.number().int().nonnegative().optional(),
  /** Error summary from the most recent failed workflow run triggered by this timer. */
  lastError: z.string().optional(),
  /** Total number of scheduled firings for this dynamic timer. */
  fireCount: z.number().int().nonnegative().optional(),
  /** Maximum number of firings before auto-stopping. */
  maxFires: z.number().int().positive().optional(),
  /** Epoch ms deadline after which no further firings are scheduled. */
  expiresAt: z.number().optional(),
  /** Principal owning this dynamic timer. */
  owner: principalSchema.optional(),
  /** Optional structured JSON object payload (included in `detail: "full"` and `timer.get`). */
  payload: TimerPayload.optional(),
});
export type TimerEntity = z.infer<typeof TimerEntity>;

/** What `timer.list` shows: the pending sleeps and configured timers. */
export const timerList = actionRef("timer.list", {
  description:
    "List configured static/dynamic timers and pending durable sleeps ordered by next due time (default limit 20; pass section or cursor for more).",
  input: z.object({
    section: z
      .enum(["all", "timers", "sleeps"])
      .optional()
      .describe('Select "timers" or "sleeps" (omit for overview)'),
    name: z.string().min(1).optional().describe("Filter timers by name prefix"),
    status: TimerStatus.optional().describe("Filter timers by lifecycle status"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("Include missed policy, source, payload, and null lastFiring fields"),
    limit: z.number().int().min(1).max(100).optional().describe("Max items per page (default 20, max 100)"),
    cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    sleeps: z.array(PendingSleep).optional(),
    timers: z.array(TimerEntity).optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** One timer by its name. */
export const timerGet = actionRef("timer.get", {
  description: "Read a named timer's schedule, status, next due timestamp, payload, and last firing record.",
  input: z.object({
    name: z.string().min(1).describe("Timer name from timer.list"),
    detail: z.enum(["summary", "full"]).optional().describe("Include missed policy, source, and null lastFiring"),
  }),
  output: TimerEntity,
});

/** Preview upcoming fire timestamps for a schedule without creating a timer. */
export const timerPreview = actionRef("timer.preview", {
  description: "Preview upcoming fire timestamps for a timer schedule using the host's DST-safe scheduler.",
  input: z.object({
    schedule: TimerSchedule.describe("Schedule: every { ms }, at { at }, daily { time, timeZone? }, or cron { expr, timeZone? }"),
    from: z.number().int().optional().describe("Starting epoch ms (defaults to current host clock)"),
    count: z.number().int().min(1).max(20).optional().describe("Number of upcoming fire times to compute (1-20, default 5)"),
    expiresAt: z.number().int().optional().describe("Optional expiration epoch ms bound"),
    maxFires: z.number().int().positive().optional().describe("Optional firing count cap"),
  }),
  output: z.object({
    times: z.array(z.number()),
    exhausted: z.boolean(),
  }),
});

/** Create a dynamic one-shot or recurring timer at runtime. */
export const timerCreate = actionRef("timer.create", {
  description:
    "Create a dynamic one-shot or recurring timer (every, at, daily, or 5-field cron with optional IANA timeZone).",
  input: z.object({
    name: TimerId.optional().describe("Optional unique timer name without whitespace (auto-generated tmr-<short> if omitted)"),
    description: EntityDescription.optional().describe("Short single-line description (3-60 chars)"),
    schedule: TimerSchedule.describe("Schedule: every { ms }, at { at }, daily { time, timeZone? }, or cron { expr, timeZone? }"),
    missed: TimerMissedRule.optional().describe('Policy for dues missed while host was down: "once" (default) or "skip"'),
    overlap: TimerOverlap.optional().describe('Overlap handling when a previous triggered workflow run is still active: "parallel" (default) or "skip"'),
    autoPauseAfter: z.number().int().positive().optional().describe("Optional consecutive failed workflow runs threshold before auto-pausing as error_paused"),
    maxFires: z.number().int().positive().optional().describe("Optional maximum number of firings before auto-stopping"),
    expiresAt: z.number().int().optional().describe("Optional epoch ms deadline after which no new firings are scheduled"),
    payload: TimerPayload.optional().describe("Optional JSON object payload delivered in each timer.fired record"),
  }),
  output: TimerEntity,
});

/** Modify an existing dynamic timer. */
export const timerUpdate = actionRef("timer.update", {
  description: "Update a dynamic timer's schedule, description, missed/overlap policy, autoPauseAfter, maxFires, expiresAt, or payload.",
  input: z.object({
    name: z.string().min(1).describe("Dynamic timer name to update"),
    description: EntityDescription.nullable().optional().describe("Updated description, or null to revert to automatic description"),
    schedule: TimerSchedule.optional().describe("Updated schedule"),
    missed: TimerMissedRule.optional().describe('Updated missed-due policy ("once" or "skip")'),
    overlap: TimerOverlap.optional().describe('Updated overlap policy ("parallel" or "skip")'),
    autoPauseAfter: z.number().int().positive().nullable().optional().describe("Updated consecutive-failure auto-pause threshold, or null to clear"),
    maxFires: z.number().int().positive().nullable().optional().describe("Updated firing cap, or null to clear"),
    expiresAt: z.number().int().nullable().optional().describe("Updated expiration epoch ms, or null to clear"),
    payload: TimerPayload.nullable().optional().describe("Updated JSON object payload, or null to clear"),
  }),
  output: TimerEntity,
});

/** Manually trigger a dynamic timer immediately without shifting its schedule or scheduled fire count. */
export const timerTrigger = actionRef("timer.trigger", {
  description: "Manually emit timer.fired for a dynamic timer immediately without shifting nextDue or scheduled fireCount.",
  input: z.object({
    name: z.string().min(1).describe("Dynamic timer name to trigger immediately"),
    requestKey: z.string().min(1).max(200).optional().describe("Optional idempotency key; repeating returns the original firing with duplicate: true"),
    allowPaused: z.boolean().optional().describe("Allow manually triggering a paused or error_paused timer (default true)"),
  }),
  output: z.object({
    firing: idSchema("firing"),
    due: z.number(),
    at: z.number(),
    duplicate: z.boolean().optional(),
  }),
});

/** Pause an active dynamic timer. */
export const timerPause = actionRef("timer.pause", {
  description: "Pause an active dynamic timer so it does not fire until resumed.",
  input: z.object({
    name: z.string().min(1).describe("Dynamic timer name to pause"),
  }),
  output: TimerEntity,
});

/** Resume a paused dynamic timer without bursting missed firings from the pause window. */
export const timerResume = actionRef("timer.resume", {
  description: "Resume a paused dynamic timer, recomputing nextDue from now so missed firings during pause do not burst.",
  input: z.object({
    name: z.string().min(1).describe("Paused dynamic timer name to resume"),
  }),
  output: TimerEntity,
});

/** Permanently remove a dynamic timer. */
export const timerRemove = actionRef("timer.remove", {
  description: "Remove a dynamic timer and cancel all future firings.",
  input: z.object({
    name: z.string().min(1).describe("Dynamic timer name to remove"),
  }),
  output: z.object({
    name: TimerId,
    removed: z.literal(true),
  }),
});
