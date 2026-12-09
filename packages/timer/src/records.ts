/**
 * The records of the timer module: a timer fired.
 *
 * A firing is an external input: it starts its own chain, and the root of that chain is the
 * firing itself. What the record carries is enough to say which
 * timer fired, when it was due and when it was written — the due time is the timer's own
 * schedule, and the write time is when the host got to it.
 */

import { EntityDescription, actionRef, idSchema, queryOf, record } from "@niwa-labs/core";
import type { TypeQuery } from "@niwa-labs/core";
import { z } from "zod";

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

/**
 * A timer fired.
 *
 * `timer` is the id of the timer, `due` the moment it was due (milliseconds since the epoch),
 * and `at` the moment the firing was written.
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
  }),
);

/** The data of a firing: which timer, when it was due, when it was written. */
export type TimerFiredData = z.infer<typeof TimerFired.schema>;

/** The firings of one timer: the query a trigger, a wait and a read of the history share. */
export function timerFiredQuery(timer: TimerId): TypeQuery<TimerFiredData> {
  return queryOf(TimerFired, { timer });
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
  z.object({ kind: z.literal("daily"), time: z.string() }),
]);
export type TimerSchedule = z.infer<typeof TimerSchedule>;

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
  missed: z.enum(["once", "skip"]).optional(),
  /** The next moment the timer is due, in milliseconds since the epoch; null when it is done. */
  nextDue: z.number().nullable(),
  /** The firing with the latest due (omitted in summary when never fired; explicit `null` with `detail: "full"`). */
  lastFiring: idSchema("firing").nullable().optional(),
});
export type TimerEntity = z.infer<typeof TimerEntity>;

/** What `timer.list` shows: the pending sleeps and configured timers. */
export const timerList = actionRef("timer.list", {
  description:
    "List configured recurring timers and pending durable sleeps ordered by next due time (default limit 20; pass section or cursor for more).",
  input: z.object({
    section: z
      .enum(["all", "timers", "sleeps"])
      .optional()
      .describe("Select \"timers\" or \"sleeps\" (omit for overview)"),
    name: z.string().min(1).optional().describe("Filter timers by name prefix"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("Include missed policy and null lastFiring fields"),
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
  description: "Read a named timer's schedule, next due timestamp, and last firing record.",
  input: z.object({
    name: z.string().min(1).describe("Timer name from timer.list"),
    detail: z.enum(["summary", "full"]).optional().describe("Include missed policy and null lastFiring"),
  }),
  output: TimerEntity,
});
