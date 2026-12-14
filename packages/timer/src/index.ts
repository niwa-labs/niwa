/**
 * The timer module: wake at a moment, on a period, at a daily clock time, or on a 5-field cron schedule.
 *
 * A timer is a declaration, not a thread. `timer.every(60000)`, `timer.at(date)`, `timer.daily("21:00")`,
 * and `timer.cron("0 9 * * 1-5")` say when static timers should fire, and `timer.create` / `timer.update` /
 * `timer.pause` / `timer.resume` / `timer.remove` manage dynamic timers persisted in the journal.
 * A firing is an external input: it starts its own chain, and the root of that chain is the firing itself.
 *
 * **A trigger is a filter over the firing type.** `timer.fired("daily-digest")` is not a new
 * record type: it is "timer.fired" narrowed to the firings of one timer (`{ timer: "daily-digest" }`).
 * A handler of a trigger is woken by exactly those firings and by no others, so two plugins can
 * watch two timers of the same host without seeing each other's. A trigger made with a schedule
 * (`timer.daily("21:00")`, `timer.cron("0 9 * * 1-5")`) carries it: the plugin whose handler subscribes
 * to it offers the timer, so subscribing is all it takes for the timer to be scheduled.
 *
 * **A firing is written once.** The id of a firing is `fire-<hash>` in the common id format, the
 * hash of the timer and the moment it was due, never of the moment it was written. The same due
 * time always has the same id, so a firing written twice (a host that restarted, a tick that
 * overlapped) is the same record and not a second fact. A deterministic id makes a repeated write
 * harmless.
 *
 * **What happens when the host was down.** Every timer says what to do with the dues it missed
 * while the host was not running:
 *
 * - `"once"` (the default): after the host starts, the timer fires exactly once for all the
 *   dues it missed, and the schedule continues from that firing: a schedule holds one next due, and it
 *   is recomputed from the moment of the firing, so the missed slots collapse into one firing instead
 *   of being replayed.
 * - `"skip"`: the missed dues are gone. The timer fires the next time it is due, and nothing is
 *   said about what was missed.
 *
 * The next due of every timer is kept in the `timer_schedules` table, so the host knows after a
 * restart which dues it missed. Dynamic timer definitions and lifecycle changes are event-sourced
 * from `timer.created`, `timer.updated`, `timer.paused`, `timer.removed`, and `timer.fired`.
 *
 * **A sleep is a wait, and a wait is durable.** `sleep(ms)` inside a handler says when the code
 * may go on: the moment is read through the clock of the host, the wait is a step of the
 * invocation, and the wake that ends it is a record in the journal.
 */

import { createHash } from "node:crypto";
import {
  DEFAULT_PAGE_LIMIT,
  DeniedError,
  EntityDescription,
  IdIndex,
  IntegrityError,
  OWNER,
  UnknownId,
  ValidationError,
  action,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  idSchema,
  principalId,
  recordId,
  recordTypeName,
  seq,
  shortRun,
  stableJson,
  timestamp,
} from "@niwa-labs/core";
import type {
  Caller,
  Id,
  JournalReader,
  Principal,
  RecordId,
  RecordType,
  StoredRecord,
  Timestamp,
} from "@niwa-labs/core";
import { eq } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { TIMER_OFFER, plugin } from "@niwa-labs/plugin";
import type { MissedRule, Plugin, PluginDb, PluginMigration, ServiceContext, TimerDef, TimerOffer } from "@niwa-labs/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/surface/contract";
import { z } from "zod";

import {
  nextCronDue,
  nextTimeOfDayInZone,
  parseCron,
  parseTimeOfDay,
  previewSchedule,
  validateTimeZone,
} from "./cron.ts";
import type {
  ParsedCron,
  PreviewScheduleInput,
  PreviewScheduleOptions,
  PreviewScheduleResult,
} from "./cron.ts";
import {
  PendingSleep,
  SleepRequested,
  TimerCreated,
  TimerEntity,
  TimerFired,
  TimerId,
  TimerMissedRule,
  TimerOverlap,
  TimerPauseReason,
  TimerPaused,
  TimerPayload,
  TimerRemoved,
  TimerSchedule,
  TimerSkipReason,
  TimerSkipped,
  TimerSlept,
  TimerStatus,
  TimerTriggerSource,
  TimerUpdated,
  clockOf,
  cron,
  readSleepKey,
  sleepKey,
  timerCreate,
  timerFiredQuery,
  timerGet,
  timerId,
  timerList,
  timerPause,
  timerPreview,
  timerRemove,
  timerResume,
  timerSleepRequest,
  timerTrigger,
  timerTriggerOf,
  timerUpdate,
} from "./records.ts";
import type {
  ScheduledTimerTrigger,
  SleepKey,
  SleepRequestedData,
  TimerCreatedData,
  TimerFiredData,
  TimerOptions,
  TimerPausedData,
  TimerRemovedData,
  TimerSkippedData,
  TimerSleptData,
  TimerTrigger,
  TimerUpdatedData,
  ZonedTimerOptions,
} from "./records.ts";
import { createTimersSurface, timerRowFromEntity, timersUiModule } from "./surface.ts";
import type { TimerSafeRow, TimerSurfaceDeps, TimerSurfaceRow } from "./surface.ts";

export {
  PendingSleep,
  SleepRequested,
  TimerCreated,
  TimerEntity,
  TimerFired,
  TimerId,
  TimerMissedRule,
  TimerOverlap,
  TimerPauseReason,
  TimerPaused,
  TimerPayload,
  TimerRemoved,
  TimerSchedule,
  TimerSkipReason,
  TimerSkipped,
  TimerSlept,
  TimerStatus,
  TimerTriggerSource,
  TimerUpdated,
  clockOf,
  cron,
  nextCronDue,
  nextTimeOfDayInZone,
  parseCron,
  previewSchedule,
  readSleepKey,
  sleepKey,
  timerCreate,
  timerFiredQuery,
  timerGet,
  timerId,
  timerList,
  timerPause,
  timerPreview,
  timerRemove,
  timerResume,
  timerSleepRequest,
  timerTrigger,
  timerUpdate,
  validateTimeZone,
  createTimersSurface,
  timerRowFromEntity,
  timersUiModule,
};
export type {
  ParsedCron,
  PreviewScheduleInput,
  PreviewScheduleOptions,
  PreviewScheduleResult,
  ScheduledTimerTrigger,
  SleepKey,
  SleepRequestedData,
  TimerCreatedData,
  TimerFiredData,
  TimerOptions,
  TimerPausedData,
  TimerRemovedData,
  TimerSafeRow,
  TimerSkippedData,
  TimerSleptData,
  TimerSurfaceDeps,
  TimerSurfaceRow,
  TimerTrigger,
  TimerUpdatedData,
  ZonedTimerOptions,
};
// The definition of a timer and the point plugins offer one at (`TIMER_OFFER`) are the plugin layer's: a plugin that
// needs a timer offers it without importing this module.
export type { MissedRule, TimerDef };

/** How long a write that failed waits before it is tried again. */
const RETRY_MS = 1000;

/** Default guardrails for dynamically created timers. */
const DEFAULT_MIN_INTERVAL_MS = 60_000;
const DEFAULT_MAX_DYNAMIC_TIMERS = 500;
const DEFAULT_MAX_TIMERS_PER_OWNER = 50;
const DEFAULT_MAX_PAYLOAD_BYTES = 16_384;

/** The rule a timer uses when it says nothing: one firing for all the missed dues. */
export const DEFAULT_MISSED: MissedRule = "once";

/** Default overlap policy for dynamic timers when an earlier triggered workflow run is still unfinished. */
export const DEFAULT_OVERLAP: TimerOverlap = "parallel";

/** Raw workflow record type names observed directly in the journal without importing `@niwa-labs/workflow`. */
const WF_RUN_REQUESTED = recordTypeName("workflow.run.requested");
const WF_RUN_STARTED = recordTypeName("workflow.run.started");
const WF_RUN_FINISHED = recordTypeName("workflow.run.finished");
const WF_RUN_SUPERSEDED = recordTypeName("workflow.run.superseded");

/** Guardrail options for dynamically created timers. Static host-boot timers are unaffected. */
export interface TimersOptions {
  /** Minimum period in milliseconds for dynamic `every` timers (default: 60_000). */
  readonly minIntervalMs?: number;
  /** Maximum active dynamic timers across the host (default: 500). */
  readonly maxDynamicTimers?: number;
  /** Maximum active dynamic timers per owner principal (default: 50). */
  readonly maxTimersPerOwner?: number;
  /** Maximum UTF-8 byte length of a dynamic timer's serialized JSON `payload` (default: 16_384). */
  readonly maxPayloadBytes?: number;
}

/**
 * The trigger of one timer: the firings of that timer, as a type a handler can be written for.
 *
 * The trigger carries the type it narrows, so a handler of it is named after the type by
 * default — but two triggers of two timers are two handlers, so each carries its own name.
 */
export function timerFired(id: string): TimerTrigger {
  return timerTriggerOf(timerId(id), undefined);
}

/**
 * The trigger of a timer that fires every period.
 *
 * The id of the timer is the period by default: `every:60000`. Two timers with the same period
 * are the same timer, so a second one needs an id of its own.
 */
export function every(ms: number, options: TimerOptions = {}): ScheduledTimerTrigger {
  requirePeriod(ms);
  const key = timerId(options.id ?? `every:${ms}`);
  return timerTriggerOf(key, { id: key, every: ms, ...describedBy(options) });
}

/**
 * The trigger of a timer that fires once, at a moment.
 *
 * The id of the timer is the moment by default: `at:1735689600000`.
 */
export function at(moment: number | Date, options: TimerOptions = {}): ScheduledTimerTrigger {
  const due = timestamp(moment instanceof Date ? moment.getTime() : moment);
  const key = timerId(options.id ?? `at:${due}`);
  return timerTriggerOf(key, { id: key, at: due, ...describedBy(options) });
}

/**
 * The trigger of a timer that fires every day at a time of day, `"HH:MM"` in local time or an optional IANA `timeZone`.
 *
 * The id of the timer is `daily:21:00` (or `daily:21:00@Europe/Moscow` when a time zone is given) by default.
 */
export function daily(time: string, options: ZonedTimerOptions = {}): ScheduledTimerTrigger {
  const clock = parseTimeOfDay(time);
  const tz = options.timeZone === undefined ? undefined : validateTimeZone(options.timeZone);
  const defaultId = tz === undefined ? `daily:${clock}` : `daily:${clock}@${tz}`;
  const key = timerId(options.id ?? defaultId);
  return timerTriggerOf(key, {
    id: key,
    daily: clock,
    ...(tz === undefined ? {} : { timeZone: tz }),
    ...describedBy(options),
  });
}

/** The description a timer's options carry, as the part of a definition it is. */
function describedBy(options: TimerOptions): { readonly description?: string } {
  return options.description === undefined ? {} : { description: options.description };
}

/** The id of a firing: `fire-<hash>`. */
export type FiringId = Id<"firing">;

/** What a firing is born from: the timer and the moment it was due. */
function firingSeed(timer: string, due: number): RecordId {
  return recordId(`timer:${timer}:${due}`);
}

/** Deterministic seed for an idempotent manual firing keyed by `(timer, incarnation, requestKey)`. */
function manualKeySeed(timer: string, incarnation: number, requestKey: string): RecordId {
  return recordId(`timer-manual:${timer}:i${String(incarnation)}:key:${requestKey}`);
}

/** Deterministic seed for a manual firing without an explicit caller `requestKey`. */
function manualOpSeed(timer: string, operationId: string): RecordId {
  return recordId(`timer-manual:${timer}:op:${operationId}`);
}

/** Deterministic record id for one skipped scheduled due. */
function skippedId(timer: string, due: number): RecordId {
  return recordId(`timer:skipped:${timer}:${due}`);
}

/**
 * The id of the firing of one timer at one due: `fire-<hash of the timer and the due>`.
 *
 * It is a function of the timer and the moment it was due, so the same firing written twice is
 * the same record. The host writes it with this id, and the journal keeps one record per id.
 */
export function firingId(ids: IdIndex<"firing">, timer: TimerId, due: Timestamp): FiringId {
  return ids.issue(firingSeed(timer, due));
}

/**
 * The id of the wake of one sleep: `timer:slept:${key}`.
 *
 * It is a function of the sleeping place, so a wake written twice is the same record: a host that
 * restarts and finds the sleep still waiting writes the same wake, not a second one.
 */
export function sleptId(key: SleepKey): RecordId {
  return recordId(`timer:slept:${key}`);
}

/**
 * The timers of niwa, as one name.
 *
 * `timer.daily("21:00")`, `timer.cron("0 9 * * 1-5")`, `timer.every(60000)` and `timer.at(date)` are
 * the triggers a handler can be written for; `timer.fired(id)` is the trigger of a timer that was declared elsewhere.
 */
export const timer = {
  /** A timer that fires once, at a moment. */
  at,
  /** A timer that fires on a 5-field cron schedule, optionally in an IANA time zone. */
  cron,
  /** A timer that fires every day at a time of day, "HH:MM" in local time or an optional IANA time zone. */
  daily,
  /** A timer that fires every period. */
  every,
  /** The firings of one timer, as a type a handler can be written for. */
  fired: timerFired,
};

/**
 * What a handler that sleeps needs the host to have: the timers plugin declares the two records
 * of a sleep. A handler that calls `timer.sleep-request` names them in `requires`, so a host without the timers
 * refuses to serve instead of failing when a sleep is asked for.
 */
export const SLEEP_NEEDS: readonly RecordType<any>[] = [
  { ...SleepRequested, provider: "timers" },
  { ...TimerSlept, provider: "timers" },
];

/**
 * What the plugin remembers about one timer: when it is due, and whether it is done.
 *
 * `schedule` is the schedule the due was computed for: a timer that is declared again with
 * another schedule under the same id does not inherit the due of the old one.
 */
interface ScheduleEntry {
  readonly id: string;
  /** The next moment the timer is due, in milliseconds since the epoch. */
  readonly due: number;
  /** True when the timer has fired and will not fire again. */
  readonly done: boolean;
  /** The schedule the due belongs to, as `scheduleKey` writes it. */
  readonly schedule: string;
}

/** Drizzle table persisting each timer's remembered schedule across restarts. */
export const timerSchedules = sqliteTable("timer_schedules", {
  id: text("id").primaryKey(),
  due: integer("due").notNull(),
  done: integer("done").notNull(),
  schedule: text("schedule").notNull(),
});

const TIMER_MIGRATIONS: readonly PluginMigration[] = [
  {
    version: 1,
    name: "create_timer_schedules",
    sql: `
CREATE TABLE IF NOT EXISTS timer_schedules (
  id       TEXT    PRIMARY KEY,
  due      INTEGER NOT NULL,
  done     INTEGER NOT NULL,
  schedule TEXT    NOT NULL
);
`,
  },
];

/** The remembered schedule by the id of the timer. */
function savedBy(db: PluginDb): Map<string, ScheduleEntry> {
  if (!db.open) return new Map();
  const rows = db.client.select().from(timerSchedules).all();
  return new Map(
    rows.map((row) => [
      row.id,
      { id: row.id, due: row.due, done: row.done !== 0, schedule: row.schedule },
    ]),
  );
}

/** The schedule of a definition as text, to tell whether a remembered due still belongs to it. */
function scheduleKey(def: TimerDef): string {
  return stableJson(scheduleOf(def));
}

/** Dynamic timer state folded from the journal. */
interface DynamicTimerRecord {
  readonly name: TimerId;
  description?: EntityDescription;
  schedule: TimerSchedule;
  missed: MissedRule;
  overlap: TimerOverlap;
  autoPauseAfter?: number;
  maxFires?: number;
  expiresAt?: number;
  payload?: TimerPayload;
  readonly owner?: Principal;
  paused: boolean;
  errorPaused: boolean;
  consecutiveFailures: number;
  lastError?: string;
  fireCount: number;
  generation: number;
  incarnation: number;
  createdAt: number;
  updatedAt: number;
  /** Moment of the latest resume, used on restart to prevent replaying pre-pause saved dues. */
  resumedAt?: number;
}

/** One timer, as the scheduler keeps it. */
interface Scheduled {
  readonly id: TimerId;
  readonly source: "static" | "dynamic";
  def: TimerDef;
  parsedCron?: ParsedCron;
  description: EntityDescription;
  autoDescription: boolean;
  missed: MissedRule;
  overlap: TimerOverlap;
  autoPauseAfter?: number;
  paused: boolean;
  errorPaused: boolean;
  consecutiveFailures: number;
  lastError?: string;
  generation: number;
  maxFires?: number;
  expiresAt?: number;
  payload?: TimerPayload;
  readonly owner?: Principal;
  /** The next moment the timer is due. Meaningless once done or paused. */
  due: Timestamp;
  /** True when the timer has completed and will not fire again. */
  done: boolean;
  /** True while the firing or skip of the due is being written. */
  firing: boolean;
  /** A failed write is not tried again before this moment. */
  retryAt: number;
  /** Monotonic in-memory version incremented when schedule/resume changes `due` while a write may be in-flight. */
  armVersion: number;
  /** True once removed so in-flight firing callbacks never re-persist or re-arm it. */
  removed: boolean;
}

interface LiveScheduler {
  now(): Timestamp;
  upsert(record: DynamicTimerRecord, recomputeDue: boolean): void;
  pause(name: TimerId, errorPaused?: boolean): void;
  resume(record: DynamicTimerRecord): void;
  remove(name: TimerId): void;
  stateOf(
    name: TimerId,
  ): { readonly due: number; readonly done: boolean; readonly paused: boolean; readonly errorPaused: boolean } | undefined;
}

function requirePositiveInt(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function isOwnerCaller(caller: Caller): boolean {
  return caller.kind !== "client" || caller.principal?.kind === "owner";
}

function callerPrincipal(caller: Caller): Principal {
  if (caller.kind !== "client" || caller.principal?.kind === "owner") return OWNER;
  if (caller.principal !== undefined) return caller.principal;
  return { kind: "client", id: principalId(String(caller.id)) };
}

function samePrincipal(a: Principal | undefined, b: Principal | undefined): boolean {
  return a !== undefined && b !== undefined && a.kind === b.kind && a.id === b.id;
}

/**
 * The timers of one host, as a plugin.
 *
 * The plugin declares the firing, sleep, and dynamic timer lifecycle record types and runs one
 * service: the scheduler. The service starts when the host starts serving and stops when it closes
 * or the plugin is unloaded.
 *
 * The timers are given as plain definitions or as the triggers that declare them; a trigger
 * carries its schedule with it.
 */
export function timers(
  defs: readonly (TimerDef | ScheduledTimerTrigger)[] = [],
  options: TimersOptions = {},
): Plugin {
  const minIntervalMs = requirePositiveInt("minIntervalMs", options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);
  const maxDynamicTimers = requirePositiveInt("maxDynamicTimers", options.maxDynamicTimers ?? DEFAULT_MAX_DYNAMIC_TIMERS);
  const maxTimersPerOwner = requirePositiveInt("maxTimersPerOwner", options.maxTimersPerOwner ?? DEFAULT_MAX_TIMERS_PER_OWNER);
  const maxPayloadBytes = requirePositiveInt("maxPayloadBytes", options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES);

  const listed = defs.map((def) => build(defOf(def)));
  const ids = new Set<TimerId>();
  for (const { id } of listed) {
    if (ids.has(id)) throw new Error(`two timers have the id "${id}": a timer id must name one timer`);
    ids.add(id);
  }
  return plugin("timers", (api) => {
    api.declare(
      TimerFired,
      TimerSkipped,
      SleepRequested,
      TimerSlept,
      TimerCreated,
      TimerUpdated,
      TimerPaused,
      TimerRemoved,
    );
    /**
     * The static timers of the host: the listed ones, then the ones the plugins offer (`TIMER_OFFER`). A listed
     * timer wins over an offered one of the same id: the owner's list is how a plugin's schedule is changed.
     * Read when the host serves, so the plugins that offer may be installed in any order.
     */
    let known: Scheduled[] | undefined;
    const scheduleOfHost = (): Scheduled[] => {
      if (known !== undefined) return known;
      const all = [...listed];
      for (const { plugin: offeredBy, value } of api.offers(TIMER_OFFER)) {
        const entry = build(defOf(value));
        const same = all.find((one) => one.id === entry.id);
        if (same === undefined) all.push(entry);
        else if (stableJson(same.def) !== stableJson(entry.def)) {
          console.error(`niwa: the timer "${entry.id}" that "${offeredBy}" offers is also listed, with another schedule: the listed one is used`);
        }
      }
      known = all;
      return all;
    };
    api.db.migrate(TIMER_MIGRATIONS);
    /** Unified catch-up ledger for firings and dynamic timer lifecycle records. */
    const ledger = new TimerLedger(() => api.journal?.());
    const firingIds = new IdIndex("firing", () => ledger.issued());
    /**
     * The sleeps that are asked for while the host serves, by the key of the sleeping place.
     *
     * It is set when the service starts: a sleep asked for before the service is up is found by
     * the scan the service makes when it starts.
     */
    let askSleep: ((data: SleepRequestedData) => void) | undefined;
    /** Bridge from actions into the live scheduler while the service is running. */
    let live: LiveScheduler | undefined;
    let surfaceGen = 0;
    const surfaceListeners = new Set<(keys?: readonly string[], generation?: number) => void>();
    const notifySurface = (keys?: readonly string[]): void => {
      surfaceGen += 1;
      for (const listener of surfaceListeners) {
        listener(keys, surfaceGen);
      }
    };

    api.service((ctx) => {
      const journal = api.journal?.();
      let stopped = false;
      const saved = savedBy(api.db);
      const running = new Map<TimerId, Scheduled>();

      for (const base of scheduleOfHost()) {
        const kept = saved.get(base.id);
        const state =
          kept === undefined || kept.schedule !== scheduleKey(base.def)
            ? initialState(base, ctx.now(), 0)
            : settle(base, kept, journal, firingIds, 0);
        running.set(base.id, { ...base, due: timestamp(state.due), done: state.done });
      }

      for (const dyn of ledger.dynamicEntries()) {
        if (running.has(dyn.name)) {
          console.error(`niwa: dynamic timer "${dyn.name}" is shadowed by a static timer of the same id`);
          continue;
        }
        const built = buildDynamic(dyn);
        const kept = saved.get(built.id);
        const staleAfterResume = kept !== undefined && dyn.resumedAt !== undefined && kept.due <= dyn.resumedAt;
        let state: { due: number; done: boolean };
        if (built.maxFires !== undefined && dyn.fireCount >= built.maxFires) {
          state = { due: kept?.due ?? ctx.now(), done: true };
        } else if (staleAfterResume) {
          const baseNow = timestamp(Math.max(ctx.now(), dyn.resumedAt!));
          state = resumedState(built, baseNow, dyn.fireCount);
        } else if (kept === undefined || kept.schedule !== scheduleKey(built.def)) {
          state = initialState(built, ctx.now(), dyn.fireCount);
        } else {
          state = settle(built, kept, journal, firingIds, dyn.fireCount);
        }
        running.set(built.id, { ...built, due: timestamp(state.due), done: state.done });
      }

      // Clean up any timer_schedules rows left behind by removed dynamic timers.
      for (const removedId of ledger.removedNames()) {
        if (!running.has(removedId as TimerId)) {
          forget(api.db, removedId);
        }
      }

      // The sleeps that are over, by the key of the sleeping place, and the wakes that are
      // armed for the ones that are not.
      const ended = new Set<SleepKey>();
      // The wakes whose record is being written: not over until the write is confirmed.
      const writing = new Set<SleepKey>();
      const wakes = new Map<SleepKey, () => void>();
      const wake = async (key: SleepKey): Promise<void> => {
        if (stopped || ended.has(key) || writing.has(key)) return;
        writing.add(key);
        try {
          await ctx.emit(TimerSlept, { key }, { id: sleptId(key) });
          ended.add(key);
        } catch (error) {
          if (error instanceof IntegrityError) {
            ended.add(key);
            return;
          }
          if (stopped) return;
          console.error(
            `niwa: the sleep "${key}" could not be woken, it is tried again: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          armSleep(key, ctx.now() + RETRY_MS);
        } finally {
          writing.delete(key);
        }
      };
      const armSleep = (key: SleepKey, at: number): void => {
        wakes.get(key)?.();
        wakes.delete(key);
        if (at <= ctx.now()) {
          void wake(key);
          return;
        }
        const cancel = ctx.schedule(at, () => {
          wakes.delete(key);
          return wake(key);
        });
        wakes.set(key, cancel);
      };
      askSleep = (data: SleepRequestedData): void => {
        const key = readSleepKey(data.key);
        if (key === undefined) return skipped("a sleep request", data.key);
        if (stopped || ended.has(key)) return;
        armSleep(key, data.at);
      };
      const scan = (): void => {
        for (const row of journal?.since(seq(0), [TimerSlept.name]) ?? []) {
          const key = readSleepKey((row.data as TimerSleptData).key);
          if (key === undefined) skipped("a wake", (row.data as TimerSleptData).key);
          else ended.add(key);
        }
        for (const row of journal?.since(seq(0), [SleepRequested.name]) ?? []) {
          const data = row.data as SleepRequestedData;
          const key = readSleepKey(data.key);
          if (key === undefined) {
            skipped("a sleep request", data.key);
            continue;
          }
          if (ended.has(key)) continue;
          armSleep(key, data.at);
        }
      };
      scan();

      let first = true;
      let cancel: (() => void) | undefined;
      /** Arm the wake for the nearest due that is still to come. */
      const arm = (): void => {
        cancel?.();
        cancel = undefined;
        if (stopped) return;
        let next: number | undefined;
        for (const entry of running.values()) {
          // A timer whose firing is being written, or that is done/paused/removed, is not armed.
          if (entry.done || entry.paused || entry.firing || entry.removed) continue;
          const at = Math.max(entry.due, entry.retryAt);
          if (next === undefined || at < next) next = at;
        }
        if (next === undefined) return;
        cancel = ctx.schedule(next, () => {
          cancel = undefined;
          return tick();
        });
      };
      /**
       * One tick: the dues that are due are fired, and the next wake is armed.
       *
       * The firings are written in parallel: a slow write must not hold up the other timers.
       * A timer goes on to its next due only when its firing is confirmed in the journal: a write
       * that failed leaves the due where it was, and it is tried again after a delay.
       */
      const tick = (): Promise<void> => {
        const now = ctx.now();
        const written: Array<Promise<void>> = [];
        for (const entry of [...running.values()]) {
          if (entry.done || entry.paused || entry.firing || entry.removed || entry.due > now || entry.retryAt > now) continue;
          const due = entry.due;

          if (entry.source === "dynamic") {
            if (entry.expiresAt !== undefined && due > entry.expiresAt) {
              entry.done = true;
              entry.retryAt = 0;
              remember(api.db, [entry]);
              continue;
            }
            const currentCount = ledger.fireCountOf(entry.id);
            if (entry.maxFires !== undefined && currentCount >= entry.maxFires) {
              entry.done = true;
              entry.retryAt = 0;
              remember(api.db, [entry]);
              continue;
            }
          }

          const following = nextDue(entry, now);
          const advance = (): void => {
            if (entry.removed) return;
            const countAfter = entry.source === "dynamic" ? ledger.fireCountOf(entry.id) : 0;
            const exhausted =
              following === undefined ||
              (entry.source === "dynamic" && entry.maxFires !== undefined && countAfter >= entry.maxFires) ||
              (entry.source === "dynamic" && entry.expiresAt !== undefined && following > entry.expiresAt);
            entry.due = exhausted ? due : following;
            entry.done = exhausted;
            entry.retryAt = 0;
            remember(api.db, [entry]);
            notifySurface([entry.id]);
          };

          if (first && entry.missed === "skip" && due < now) {
            advance();
            continue;
          }

          const ver = entry.armVersion;
          const activeRun = entry.source === "dynamic" && entry.overlap === "skip" ? ledger.activeRunOf(entry.id) : undefined;
          if (activeRun !== undefined) {
            entry.firing = true;
            written.push(
              emitSkipped(ctx, entry, due, now, "overlap", activeRun, journal, () => stopped || entry.removed).then(
                (confirmed) => {
                  entry.firing = false;
                  if (stopped || entry.removed) return;
                  try {
                    if (confirmed) {
                      if (entry.armVersion === ver) advance();
                    } else {
                      entry.retryAt = ctx.now() + RETRY_MS;
                    }
                  } finally {
                    arm();
                  }
                },
              ),
            );
            continue;
          }

          const nextFireCount = entry.source === "dynamic" ? ledger.fireCountOf(entry.id) + 1 : undefined;
          entry.firing = true;
          written.push(
            fire(ctx, entry, due, now, nextFireCount, journal, firingIds, () => stopped || entry.removed).then((confirmed) => {
              entry.firing = false;
              if (stopped || entry.removed) return;
              try {
                if (confirmed) {
                  if (entry.armVersion === ver) {
                    advance();
                  } else if (entry.source === "dynamic") {
                    const countAfter = ledger.fireCountOf(entry.id);
                    if (entry.maxFires !== undefined && countAfter >= entry.maxFires) {
                      entry.done = true;
                      remember(api.db, [entry]);
                    }
                  }
                } else {
                  entry.retryAt = ctx.now() + RETRY_MS;
                }
              } finally {
                arm();
              }
            }),
          );
        }
        first = false;
        arm();
        return Promise.all(written).then(() => undefined);
      };

      const pendingAutoPause = new Set<string>();
      const triggerAutoPause = async (name: TimerId): Promise<void> => {
        if (stopped || pendingAutoPause.has(name)) return;
        const dyn = ledger.dynamicByName(name);
        if (
          dyn === undefined ||
          dyn.autoPauseAfter === undefined ||
          dyn.consecutiveFailures < dyn.autoPauseAfter ||
          dyn.errorPaused
        ) {
          return;
        }
        pendingAutoPause.add(name);
        const runningEntry = running.get(name);
        if (runningEntry !== undefined) {
          runningEntry.paused = true;
          runningEntry.errorPaused = true;
          arm();
          notifySurface([name]);
        }
        try {
          await api.emit(TimerPaused, {
            name: dyn.name,
            paused: true,
            reason: "error_paused",
            at: ctx.now(),
          });
        } catch (error) {
          if (!stopped) {
            console.error(
              `niwa: failed to auto-pause timer "${name}" after consecutive errors: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        } finally {
          pendingAutoPause.delete(name);
        }
      };

      const unsubCommit = api.onCommit((records) => {
        if (stopped) return;
        let sawFinished = false;
        for (const row of records) {
          if (row.type === WF_RUN_FINISHED) {
            sawFinished = true;
            break;
          }
        }
        if (!sawFinished) return;
        for (const name of ledger.timersNeedingAutoPause()) {
          if (stopped || pendingAutoPause.has(name)) continue;
          const runningEntry = running.get(name);
          if (runningEntry !== undefined) {
            runningEntry.paused = true;
            runningEntry.errorPaused = true;
            arm();
          }
          queueMicrotask(() => {
            void triggerAutoPause(name);
          });
        }
      });

      live = {
        now: () => ctx.now(),
        upsert(record: DynamicTimerRecord, recomputeDue: boolean): void {
          if (stopped) return;
          const now = ctx.now();
          const built = buildDynamic(record);
          const existing = running.get(record.name);
          if (existing === undefined) {
            const state = initialState(built, now, record.fireCount);
            const created: Scheduled = { ...built, due: timestamp(state.due), done: state.done };
            running.set(record.name, created);
            remember(api.db, [created]);
            if (!created.done && !created.paused && created.due <= now) {
              void tick();
            } else {
              arm();
            }
            notifySurface([record.name]);
            return;
          }
          existing.def = built.def;
          existing.parsedCron = built.parsedCron;
          existing.description = built.description;
          existing.autoDescription = built.autoDescription;
          existing.missed = built.missed;
          existing.overlap = built.overlap;
          existing.autoPauseAfter = built.autoPauseAfter;
          existing.paused = built.paused;
          existing.errorPaused = built.errorPaused;
          existing.consecutiveFailures = built.consecutiveFailures;
          existing.lastError = built.lastError;
          existing.generation = built.generation;
          existing.maxFires = built.maxFires;
          existing.expiresAt = built.expiresAt;
          existing.payload = built.payload;

          if (recomputeDue) {
            const state = initialState(existing, now, record.fireCount);
            existing.due = timestamp(state.due);
            existing.done = state.done;
            existing.retryAt = 0;
            existing.armVersion += 1;
            remember(api.db, [existing]);
          } else {
            // Limits may have tightened or relaxed without changing schedule.
            const maxReached = existing.maxFires !== undefined && record.fireCount >= existing.maxFires;
            if (maxReached) {
              existing.done = true;
              remember(api.db, [existing]);
            } else if (existing.done) {
              const state = resumedState(existing, now, record.fireCount);
              if (!state.done) {
                existing.due = timestamp(state.due);
                existing.done = false;
                existing.retryAt = 0;
                existing.armVersion += 1;
                remember(api.db, [existing]);
              }
            } else if (existing.expiresAt !== undefined && existing.due > existing.expiresAt) {
              existing.done = true;
              remember(api.db, [existing]);
            }
          }
          if (!existing.done && !existing.paused && existing.due <= now) {
            void tick();
          } else {
            arm();
          }
          notifySurface([record.name]);
        },
        pause(name: TimerId, errorPaused = false): void {
          if (stopped) return;
          const entry = running.get(name);
          if (entry === undefined) return;
          entry.paused = true;
          if (errorPaused) entry.errorPaused = true;
          arm();
          notifySurface([name]);
        },
        resume(record: DynamicTimerRecord): void {
          if (stopped) return;
          const now = ctx.now();
          let entry = running.get(record.name);
          if (entry === undefined) {
            entry = buildDynamic(record);
            running.set(record.name, entry);
          }
          entry.paused = false;
          entry.errorPaused = false;
          entry.consecutiveFailures = 0;
          entry.lastError = undefined;
          entry.retryAt = 0;
          entry.armVersion += 1;
          const state = resumedState(entry, now, record.fireCount);
          entry.due = timestamp(state.due);
          entry.done = state.done;
          remember(api.db, [entry]);
          arm();
          notifySurface([record.name]);
        },
        remove(name: TimerId): void {
          const entry = running.get(name);
          if (entry !== undefined) {
            entry.removed = true;
            running.delete(name);
          }
          forget(api.db, name);
          if (!stopped) arm();
          notifySurface([name]);
        },
        stateOf(
          name: TimerId,
        ): { readonly due: number; readonly done: boolean; readonly paused: boolean; readonly errorPaused: boolean } | undefined {
          const entry = running.get(name);
          if (entry === undefined) return undefined;
          return { due: entry.due, done: entry.done, paused: entry.paused, errorPaused: entry.errorPaused };
        },
      };

      // Catch up any timer that hit `autoPauseAfter` right before a previous crash.
      for (const name of ledger.timersNeedingAutoPause()) {
        const runningEntry = running.get(name);
        if (runningEntry !== undefined) {
          runningEntry.paused = true;
          runningEntry.errorPaused = true;
        }
        void triggerAutoPause(name);
      }

      remember(api.db, [...running.values()]);
      notifySurface();
      void tick().catch((error: unknown) => {
        console.error(
          `niwa: the timer scheduler failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      return () => {
        stopped = true;
        unsubCommit();
        live = undefined;
        cancel?.();
        for (const cancelWake of wakes.values()) cancelWake();
        wakes.clear();
      };
    });

    /** The sleeps that are not over: the records that asked for them, by the sleeping place. */
    const pendingSleeps = (): Array<{ key: string; at: number; row: StoredRecord }> => {
      const journal = api.journal?.();
      const ended = new Set(journal?.since(seq(0), [TimerSlept.name]).map((row) => (row.data as TimerSleptData).key));
      const pending = new Map<string, { key: string; at: number; row: StoredRecord }>();
      for (const row of journal?.since(seq(0), [SleepRequested.name]) ?? []) {
        const data = row.data as SleepRequestedData;
        if (readSleepKey(data.key) !== undefined && !ended.has(data.key)) {
          pending.set(data.key, { key: data.key, at: data.at, row });
        }
      }
      return [...pending.values()].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
    };
    const sleepOf = ({ key, at, row }: { key: string; at: number; row: StoredRecord }): PendingSleep => {
      const asked = (api.journal?.()?.get(row.root)?.data as { run?: unknown } | undefined)?.run;
      const run = typeof asked === "string" ? shortRun(asked) : undefined;
      const label =
        String(row.id)
          .replace(/\/emit\/\d+$/, "")
          .split("/")
          .at(-1)
          ?.replace(/~arm$/, "")
          .replace(/^label:/, "") ?? "";
      const target =
        label.length > 0
          ? label
          : run === undefined && row.actor.kind === "handler"
            ? String(row.actor.handler)
            : undefined;
      return {
        key,
        at,
        ...(run === undefined ? {} : { run }),
        ...(target === undefined ? {} : { target }),
      };
    };
    api.summarize(() => ({ sleeps: pendingSleeps().length }));

    /** A timer as its caller sees it: schedule, status, next due, last firing, and dynamic metadata when applicable. */
    const entityOf = (
      entry: Scheduled,
      detail: "summary" | "full" = "summary",
      opts: { readonly includePayload?: boolean; readonly saved?: ReadonlyMap<string, ScheduleEntry> } = {},
    ): TimerEntity => {
      const liveState = live?.stateOf(entry.id);
      const saved = liveState === undefined ? (opts.saved ?? savedBy(api.db)).get(entry.id) : undefined;
      const paused = liveState?.paused ?? entry.paused;
      const errorPaused = liveState?.errorPaused ?? entry.errorPaused;
      const done = liveState?.done ?? (saved === undefined ? true : saved.done);
      const due = liveState?.due ?? saved?.due;
      const nextDue = paused || done || due === undefined ? null : due;
      const last = ledger.latestOf(entry.id);
      const full = detail === "full";
      const lastFiring = last === undefined ? null : idSchema("firing").parse(last);

      if (entry.source === "static") {
        const status = deriveStatus({
          source: "static",
          paused: false,
          errorPaused: false,
          done,
          due,
          isOneShot: entry.def.at !== undefined,
          fireCount: 0,
          lastFiring,
        });
        return {
          name: entry.id,
          ...(full || !entry.autoDescription ? { description: entry.description } : {}),
          schedule: scheduleOf(entry.def),
          ...(full || entry.missed !== "once" ? { missed: entry.missed } : {}),
          nextDue,
          status,
          ...(full || lastFiring !== null ? { lastFiring } : {}),
          ...(full ? { source: "static" as const, generation: 1 } : {}),
        };
      }

      const fireCount = ledger.fireCountOf(entry.id);
      const status = deriveStatus({
        source: "dynamic",
        paused,
        errorPaused,
        done,
        due,
        isOneShot: entry.def.at !== undefined,
        fireCount,
        lastFiring,
        maxFires: entry.maxFires,
        expiresAt: entry.expiresAt,
      });
      const includePayload = full || opts.includePayload === true;
      return {
        name: entry.id,
        ...(full || !entry.autoDescription ? { description: entry.description } : {}),
        schedule: scheduleOf(entry.def),
        ...(full || entry.missed !== "once" ? { missed: entry.missed } : {}),
        nextDue,
        status,
        ...(full || lastFiring !== null ? { lastFiring } : {}),
        source: "dynamic" as const,
        generation: entry.generation,
        ...(paused ? { paused: true as const } : {}),
        overlap: entry.overlap,
        ...(entry.autoPauseAfter === undefined ? {} : { autoPauseAfter: entry.autoPauseAfter }),
        consecutiveFailures: entry.consecutiveFailures,
        ...(entry.lastError === undefined ? {} : { lastError: entry.lastError }),
        fireCount,
        ...(entry.maxFires === undefined ? {} : { maxFires: entry.maxFires }),
        ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
        ...(entry.owner === undefined ? {} : { owner: entry.owner }),
        ...(includePayload && entry.payload !== undefined ? { payload: entry.payload } : {}),
      };
    };

    const allStaticIds = (): Set<string> => new Set(scheduleOfHost().map((entry) => String(entry.id)));

    const allDynamicEntries = (): Scheduled[] => {
      const statics = allStaticIds();
      return ledger
        .dynamicEntries()
        .filter((dyn) => !statics.has(String(dyn.name)))
        .map(buildDynamic);
    };

    const visibleTimersFor = (caller: Caller): Scheduled[] => {
      if (isOwnerCaller(caller)) {
        return [...scheduleOfHost(), ...allDynamicEntries()];
      }
      const who = callerPrincipal(caller);
      return allDynamicEntries().filter((entry) => samePrincipal(entry.owner, who));
    };

    const surface = createTimersSurface({
      listAll: () => {
        const saved = live === undefined ? savedBy(api.db) : undefined;
        return [...scheduleOfHost(), ...allDynamicEntries()].map((entry) =>
          timerRowFromEntity(entityOf(entry, "full", { saved })),
        );
      },
      findByName: (name) => {
        const saved = live === undefined ? savedBy(api.db) : undefined;
        const entry =
          scheduleOfHost().find((one) => String(one.id) === name) ??
          allDynamicEntries().find((one) => String(one.id) === name);
        return entry === undefined ? undefined : timerRowFromEntity(entityOf(entry, "full", { saved }));
      },
      subscribe: (listener) => {
        surfaceListeners.add(listener);
        return () => {
          surfaceListeners.delete(listener);
        };
      },
      generation: () => surfaceGen,
    });
    api.offer(SURFACE_SOURCE, surface.source);
    for (const slice of surface.slices) {
      api.offer(GLANCE_SLICE, slice);
    }
    api.offer(UI_MODULE, surface.uiModule);

    const findMutableDynamic = (name: string, caller: Caller): DynamicTimerRecord => {
      const isStatic = scheduleOfHost().some((entry) => String(entry.id) === name);
      if (isStatic) {
        if (isOwnerCaller(caller)) {
          throw new ValidationError("static timers cannot be modified at runtime");
        }
        throw new DeniedError("only the owner or creator may modify a timer");
      }
      const dyn = ledger.dynamicByName(name);
      if (dyn === undefined) throw new UnknownId(name, "timer");
      if (!isOwnerCaller(caller) && !samePrincipal(dyn.owner, callerPrincipal(caller))) {
        throw new DeniedError("only the owner or creator may modify this timer");
      }
      return dyn;
    };

    const validateDynamicSchedule = (schedule: TimerSchedule): TimerSchedule => {
      switch (schedule.kind) {
        case "every": {
          if (!Number.isInteger(schedule.ms) || schedule.ms <= 0) {
            throw new ValidationError(`a timer period must be a positive whole number of milliseconds, got ${String(schedule.ms)}`);
          }
          if (schedule.ms < minIntervalMs) {
            throw new ValidationError(
              `dynamic timer interval ${String(schedule.ms)}ms is below minimum ${String(minIntervalMs)}ms`,
            );
          }
          return { kind: "every", ms: schedule.ms };
        }
        case "at": {
          try {
            return { kind: "at", at: timestamp(schedule.at) };
          } catch (error) {
            throw new ValidationError(error instanceof Error ? error.message : String(error));
          }
        }
        case "daily": {
          try {
            const time = parseTimeOfDay(schedule.time);
            const tz = schedule.timeZone === undefined ? undefined : validateTimeZone(schedule.timeZone);
            return { kind: "daily", time, ...(tz === undefined ? {} : { timeZone: tz }) };
          } catch (error) {
            throw new ValidationError(error instanceof Error ? error.message : String(error));
          }
        }
        case "cron": {
          try {
            const parsed = parseCron(schedule.expr);
            const tz = schedule.timeZone === undefined ? undefined : validateTimeZone(schedule.timeZone);
            return { kind: "cron", expr: parsed.expr, ...(tz === undefined ? {} : { timeZone: tz }) };
          } catch (error) {
            throw new ValidationError(error instanceof Error ? error.message : String(error));
          }
        }
      }
    };

    const validatePayloadSize = (payload: TimerPayload | undefined): void => {
      if (payload === undefined) return;
      let serialized: string;
      try {
        serialized = JSON.stringify(payload);
      } catch {
        throw new ValidationError("timer payload must be JSON-serializable");
      }
      if (typeof serialized !== "string") {
        throw new ValidationError("timer payload must be a JSON object");
      }
      const bytes = Buffer.byteLength(serialized, "utf8");
      if (bytes > maxPayloadBytes) {
        throw new ValidationError(
          `timer payload size (${String(bytes)} bytes) exceeds maximum of ${String(maxPayloadBytes)} bytes`,
        );
      }
    };

    const generateTimerName = (operationId: string): TimerId => {
      const taken = new Set<string>([
        ...scheduleOfHost().map((entry) => String(entry.id)),
        ...ledger.dynamicEntries().map((dyn) => String(dyn.name)),
      ]);
      const digest = createHash("sha256").update(`timer\0${operationId}`).digest("hex");
      for (let len = 6; len <= 8; len += 1) {
        const candidate = `tmr-${digest.slice(0, len)}`;
        if (!taken.has(candidate)) return timerId(candidate);
      }
      for (let suffix = 1; ; suffix += 1) {
        const candidate = `tmr-${digest.slice(0, 8)}-${String(suffix)}`;
        if (!taken.has(candidate)) return timerId(candidate);
      }
    };

    const currentNow = (): Timestamp => live?.now() ?? timestamp(Date.now());

    const compareTimers = (a: TimerEntity, b: TimerEntity): number => {
      const aDue = a.nextDue ?? Number.POSITIVE_INFINITY;
      const bDue = b.nextDue ?? Number.POSITIVE_INFINITY;
      if (aDue !== bDue) return aDue - bDue;
      return String(a.name).localeCompare(String(b.name));
    };
    const TIMER_CURSOR_KEY = z.tuple([z.number().nullable(), z.string().min(1)]);
    const SLEEP_CURSOR_KEY = z.tuple([z.number(), z.string().min(1)]);

    api.action(
      action(timerList, {
        // A read changes nothing: it may be made again.
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input, ctx) => {
          const ownerCaller = isOwnerCaller(ctx.caller);
          const section = input.section ?? "all";
          if (!ownerCaller && section === "sleeps") {
            throw new DeniedError("only the owner sees the pending sleeps");
          }
          const detail = input.detail ?? "summary";
          const pageLimit = input.limit ?? DEFAULT_PAGE_LIMIT;
          const saved = live === undefined ? savedBy(api.db) : undefined;
          const allTimers = visibleTimersFor(ctx.caller)
            .filter((entry) => input.name === undefined || String(entry.id).startsWith(input.name))
            .map((entry) => entityOf(entry, detail, { saved }))
            .filter((item) => input.status === undefined || item.status === input.status)
            .sort(compareTimers);
          const allSleeps = ownerCaller ? pendingSleeps().map(sleepOf) : [];

          if (section === "timers") {
            const filterHash = hashCursorFilter({
              section,
              name: input.name ?? null,
              status: input.status ?? null,
              detail,
            });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: "timer.list",
                    filterHash,
                    keySchema: TIMER_CURSOR_KEY,
                  }).key;
            const remaining =
              after === undefined
                ? allTimers
                : allTimers.filter((item) => {
                    const aDue = item.nextDue ?? Number.POSITIVE_INFINITY;
                    const cDue = after[0] ?? Number.POSITIVE_INFINITY;
                    return aDue > cDue || (aDue === cDue && String(item.name).localeCompare(after[1]) > 0);
                  });
            const hasMore = remaining.length > pageLimit;
            const page = remaining.slice(0, pageLimit);
            const last = page.at(-1);
            return {
              timers: page,
              ...(hasMore && last !== undefined
                ? {
                    nextCursor: encodeCursor({
                      a: "timer.list",
                      f: filterHash,
                      k: [last.nextDue, String(last.name)],
                    }),
                    hasMore: true as const,
                  }
                : {}),
            };
          }

          if (section === "sleeps") {
            const filterHash = hashCursorFilter({ section });
            const after =
              input.cursor === undefined
                ? undefined
                : decodeCursor(input.cursor, {
                    action: "timer.list",
                    filterHash,
                    keySchema: SLEEP_CURSOR_KEY,
                  }).key;
            const remaining =
              after === undefined
                ? allSleeps
                : allSleeps.filter(
                    (item) => item.at > after[0] || (item.at === after[0] && item.key.localeCompare(after[1]) > 0),
                  );
            const hasMore = remaining.length > pageLimit;
            const page = remaining.slice(0, pageLimit);
            const last = page.at(-1);
            return {
              sleeps: page,
              ...(hasMore && last !== undefined
                ? {
                    nextCursor: encodeCursor({
                      a: "timer.list",
                      f: filterHash,
                      k: [last.at, last.key],
                    }),
                    hasMore: true as const,
                  }
                : {}),
            };
          }

          if (input.cursor !== undefined) {
            throw new ValidationError('pass section: "timers" or section: "sleeps" when paginating with cursor');
          }
          const timersPage = allTimers.slice(0, pageLimit);
          const sleepsPage = allSleeps.slice(0, pageLimit);
          const hasMore = allTimers.length > pageLimit || allSleeps.length > pageLimit;
          return {
            sleeps: sleepsPage,
            timers: timersPage,
            ...(hasMore ? { hasMore: true as const } : {}),
          };
        },
      }),
    );

    api.action(
      action(timerGet, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: ({ name, detail }, ctx) => {
          const entry = visibleTimersFor(ctx.caller).find((one) => String(one.id) === name);
          if (entry === undefined) throw new UnknownId(name, "timer");
          return entityOf(entry, detail ?? "summary", { includePayload: true });
        },
      }),
    );

    api.action(
      action(timerPreview, {
        recovery: "repeat",
        effect: "read",
        world: "niwa",
        run: (input) => {
          const from = input.from ?? currentNow();
          const count = input.count ?? 5;
          try {
            return previewSchedule(input.schedule, {
              from,
              count,
              ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
              ...(input.maxFires === undefined ? {} : { maxFires: input.maxFires }),
            });
          } catch (error) {
            throw new ValidationError(error instanceof Error ? error.message : String(error));
          }
        },
      }),
    );

    api.action(
      action(timerCreate, {
        recovery: "repeat-with-key",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const now = currentNow();
          const owner = callerPrincipal(ctx.caller);
          const schedule = validateDynamicSchedule(input.schedule);
          validatePayloadSize(input.payload);

          if (input.maxFires !== undefined && (!Number.isInteger(input.maxFires) || input.maxFires <= 0)) {
            throw new ValidationError(`maxFires must be a positive integer, got ${String(input.maxFires)}`);
          }
          if (
            input.autoPauseAfter !== undefined &&
            (!Number.isInteger(input.autoPauseAfter) || input.autoPauseAfter <= 0)
          ) {
            throw new ValidationError(`autoPauseAfter must be a positive integer, got ${String(input.autoPauseAfter)}`);
          }
          let expiresAt: Timestamp | undefined;
          if (input.expiresAt !== undefined) {
            try {
              expiresAt = timestamp(input.expiresAt);
            } catch (error) {
              throw new ValidationError(error instanceof Error ? error.message : String(error));
            }
            if (expiresAt < now) {
              throw new ValidationError("expiresAt is already in the past");
            }
          }

          const name = input.name ?? generateTimerName(String(ctx.operationId));
          const activeDynamic = ledger.dynamicEntries();
          if (
            scheduleOfHost().some((entry) => entry.id === name) ||
            ledger.dynamicByName(name) !== undefined
          ) {
            throw new ValidationError(`timer "${name}" already exists`);
          }

          if (activeDynamic.length >= maxDynamicTimers) {
            throw new ValidationError(
              `maximum number of dynamic timers (${String(maxDynamicTimers)}) reached`,
            );
          }
          const ownedCount = activeDynamic.filter((entry) => samePrincipal(entry.owner, owner)).length;
          if (ownedCount >= maxTimersPerOwner) {
            throw new ValidationError(
              `maximum number of dynamic timers per owner (${String(maxTimersPerOwner)}) reached`,
            );
          }

          const preview = buildDynamic({
            name,
            description: input.description,
            schedule,
            missed: input.missed ?? DEFAULT_MISSED,
            overlap: input.overlap ?? DEFAULT_OVERLAP,
            autoPauseAfter: input.autoPauseAfter,
            maxFires: input.maxFires,
            expiresAt,
            payload: input.payload,
            owner,
            paused: false,
            errorPaused: false,
            consecutiveFailures: 0,
            fireCount: 0,
            generation: 1,
            incarnation: 1,
            createdAt: now,
            updatedAt: now,
          });
          const due = firstDue(preview, now);
          if (due === undefined) {
            throw new ValidationError("schedule has no upcoming firing within 5 years");
          }
          if (expiresAt !== undefined && due > expiresAt) {
            throw new ValidationError("first scheduled firing exceeds expiresAt");
          }

          const recordData: TimerCreatedData = {
            name,
            ...(input.description === undefined ? {} : { description: input.description }),
            schedule,
            ...(input.missed === undefined ? {} : { missed: input.missed }),
            ...(input.overlap === undefined ? {} : { overlap: input.overlap }),
            ...(input.autoPauseAfter === undefined ? {} : { autoPauseAfter: input.autoPauseAfter }),
            ...(input.maxFires === undefined ? {} : { maxFires: input.maxFires }),
            ...(expiresAt === undefined ? {} : { expiresAt }),
            ...(input.payload === undefined ? {} : { payload: input.payload }),
            owner,
            at: now,
          };
          await ctx.emit(TimerCreated, recordData);
          const created = ledger.dynamicByName(name)!;
          live?.upsert(created, true);
          return entityOf(buildDynamic(created), "summary", { includePayload: true });
        },
      }),
    );

    api.action(
      action(timerUpdate, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: async (input, ctx) => {
          const existing = findMutableDynamic(input.name, ctx.caller);
          const now = currentNow();

          const nextSchedule =
            input.schedule === undefined ? existing.schedule : validateDynamicSchedule(input.schedule);
          const nextPayload =
            input.payload === undefined ? existing.payload : input.payload === null ? undefined : input.payload;
          validatePayloadSize(nextPayload);

          if (
            input.maxFires !== undefined &&
            input.maxFires !== null &&
            (!Number.isInteger(input.maxFires) || input.maxFires <= 0)
          ) {
            throw new ValidationError(`maxFires must be a positive integer, got ${String(input.maxFires)}`);
          }
          if (
            input.autoPauseAfter !== undefined &&
            input.autoPauseAfter !== null &&
            (!Number.isInteger(input.autoPauseAfter) || input.autoPauseAfter <= 0)
          ) {
            throw new ValidationError(`autoPauseAfter must be a positive integer, got ${String(input.autoPauseAfter)}`);
          }
          let nextExpiresAt: number | undefined = existing.expiresAt;
          if (input.expiresAt !== undefined) {
            if (input.expiresAt === null) {
              nextExpiresAt = undefined;
            } else {
              try {
                nextExpiresAt = timestamp(input.expiresAt);
              } catch (error) {
                throw new ValidationError(error instanceof Error ? error.message : String(error));
              }
              if (nextExpiresAt < now) {
                throw new ValidationError("expiresAt is already in the past");
              }
            }
          }

          const nextMaxFires =
            input.maxFires === undefined ? existing.maxFires : input.maxFires === null ? undefined : input.maxFires;
          const nextAutoPauseAfter =
            input.autoPauseAfter === undefined
              ? existing.autoPauseAfter
              : input.autoPauseAfter === null
                ? undefined
                : input.autoPauseAfter;
          const nextDescription =
            input.description === undefined
              ? existing.description
              : input.description === null
                ? undefined
                : input.description;
          const nextMissed = input.missed ?? existing.missed;
          const nextOverlap = input.overlap ?? existing.overlap;
          const scheduleChanged =
            input.schedule !== undefined && stableJson(nextSchedule) !== stableJson(existing.schedule);

          if (input.schedule !== undefined) {
            const preview = buildDynamic({
              ...existing,
              description: nextDescription,
              schedule: nextSchedule,
              missed: nextMissed,
              overlap: nextOverlap,
              autoPauseAfter: nextAutoPauseAfter,
              maxFires: nextMaxFires,
              expiresAt: nextExpiresAt,
              payload: nextPayload,
            });
            const due = firstDue(preview, now);
            if (due === undefined) {
              throw new ValidationError("schedule has no upcoming firing within 5 years");
            }
            if (nextExpiresAt !== undefined && due > nextExpiresAt) {
              throw new ValidationError("first scheduled firing exceeds expiresAt");
            }
          }

          const recordData: TimerUpdatedData = {
            name: existing.name,
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.schedule === undefined ? {} : { schedule: nextSchedule }),
            ...(input.missed === undefined ? {} : { missed: input.missed }),
            ...(input.overlap === undefined ? {} : { overlap: input.overlap }),
            ...(input.autoPauseAfter === undefined ? {} : { autoPauseAfter: input.autoPauseAfter }),
            ...(input.maxFires === undefined ? {} : { maxFires: input.maxFires }),
            ...(input.expiresAt === undefined ? {} : { expiresAt: nextExpiresAt ?? null }),
            ...(input.payload === undefined ? {} : { payload: input.payload }),
            at: now,
          };
          await ctx.emit(TimerUpdated, recordData);
          const updated = ledger.dynamicByName(existing.name)!;
          live?.upsert(updated, scheduleChanged);
          return entityOf(buildDynamic(updated), "summary", { includePayload: true });
        },
      }),
    );

    api.action(
      action(timerTrigger, {
        recovery: "repeat-with-key",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          const existing = findMutableDynamic(input.name, ctx.caller);
          const allowPaused = input.allowPaused ?? true;
          const currentlyPaused = live?.stateOf(existing.name)?.paused ?? existing.paused;
          if (!allowPaused && currentlyPaused) {
            throw new ValidationError(`timer "${existing.name}" is paused`);
          }

          if (input.requestKey !== undefined) {
            const previous = ledger.manualFiringOf(existing.name, input.requestKey);
            if (previous !== undefined) {
              return {
                firing: idSchema("firing").parse(previous.id),
                due: previous.due,
                at: previous.at,
                duplicate: true,
              };
            }
          }

          const now = currentNow();
          const seed =
            input.requestKey !== undefined
              ? manualKeySeed(existing.name, existing.incarnation, input.requestKey)
              : manualOpSeed(existing.name, String(ctx.operationId));
          const firing = firingIds.issue(seed);
          const id = recordId(firing);

          const data: TimerFiredData = {
            timer: existing.name,
            due: now,
            at: now,
            ...(existing.payload === undefined ? {} : { payload: existing.payload }),
            ...(existing.owner === undefined ? {} : { owner: existing.owner }),
            triggerSource: "manual",
            ...(input.requestKey === undefined ? {} : { requestKey: input.requestKey }),
          };

          try {
            await api.emit(TimerFired, data, { id });
          } catch (error) {
            if (error instanceof IntegrityError) {
              const committed = api.journal?.()?.get(id);
              if (committed !== undefined) {
                const prev = committed.data as TimerFiredData;
                return {
                  firing,
                  due: prev.due,
                  at: prev.at,
                  duplicate: true,
                };
              }
              if (input.requestKey !== undefined) {
                const previous = ledger.manualFiringOf(existing.name, input.requestKey);
                if (previous !== undefined) {
                  return {
                    firing: idSchema("firing").parse(previous.id),
                    due: previous.due,
                    at: previous.at,
                    duplicate: true,
                  };
                }
              }
            }
            throw error;
          }

          return { firing, due: now, at: now };
        },
      }),
    );

    api.action(
      action(timerPause, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: async ({ name }, ctx) => {
          const existing = findMutableDynamic(name, ctx.caller);
          if (!existing.paused) {
            const now = currentNow();
            await ctx.emit(TimerPaused, { name: existing.name, paused: true, reason: "manual", at: now });
          }
          const paused = ledger.dynamicByName(existing.name)!;
          live?.pause(existing.name, paused.errorPaused);
          return entityOf(buildDynamic(paused), "summary", { includePayload: true });
        },
      }),
    );

    api.action(
      action(timerResume, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        idempotent: true,
        run: async ({ name }, ctx) => {
          const existing = findMutableDynamic(name, ctx.caller);
          const currentlyPaused = existing.paused || live?.stateOf(existing.name)?.paused === true;
          if (currentlyPaused) {
            const now = currentNow();
            await ctx.emit(TimerPaused, { name: existing.name, paused: false, at: now });
            const resumed = ledger.dynamicByName(existing.name)!;
            live?.resume(resumed);
            return entityOf(buildDynamic(resumed), "summary", { includePayload: true });
          }
          return entityOf(buildDynamic(existing), "summary", { includePayload: true });
        },
      }),
    );

    api.action(
      action(timerRemove, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        destructive: true,
        run: async ({ name }, ctx) => {
          const existing = findMutableDynamic(name, ctx.caller);
          const now = currentNow();
          await ctx.emit(TimerRemoved, { name: existing.name, at: now });
          ledger.dynamicEntries(); // catch up immediately
          if (live !== undefined) {
            live.remove(existing.name);
          } else {
            forget(api.db, existing.name);
          }
          return { name: existing.name, removed: true as const };
        },
      }),
    );

    // A sleep is asked for by this action, as a step of the handler that sleeps: the request is a
    // record of the timers, written once.
    api.action(
      action(timerSleepRequest, {
        recovery: "repeat",
        effect: "record",
        world: "niwa",
        run: async (input, ctx) => {
          await ctx.emit(SleepRequested, input);
          return {};
        },
      }),
    );
    // A sleep that is asked for is armed at once: the wake is a record the waiting handler is
    // woken by, and it is written when the moment of the sleep comes.
    api.on(SleepRequested, { id: "timer-sleep" }, (data) => {
      askSleep?.(data);
    });
  }, { version: "1", summary: "Scheduled timers and durable sleep deadlines" });
}

/** The schedule of a timer, as data. */
function scheduleOf(def: TimerDef): TimerSchedule {
  if (def.every !== undefined) return { kind: "every", ms: def.every };
  if (def.daily !== undefined) {
    return {
      kind: "daily",
      time: def.daily,
      ...(def.timeZone === undefined ? {} : { timeZone: def.timeZone }),
    };
  }
  if (def.cron !== undefined) {
    return {
      kind: "cron",
      expr: def.cron,
      ...(def.timeZone === undefined ? {} : { timeZone: def.timeZone }),
    };
  }
  return { kind: "at", at: def.at };
}

/** Convert a dynamic `TimerSchedule` back into a `TimerDef`. */
function defFromDynamic(dyn: DynamicTimerRecord): TimerDef {
  const base = {
    id: dyn.name,
    ...(dyn.description === undefined ? {} : { description: dyn.description }),
    missed: dyn.missed,
  };
  switch (dyn.schedule.kind) {
    case "every":
      return { ...base, every: dyn.schedule.ms };
    case "at":
      return { ...base, at: dyn.schedule.at };
    case "daily":
      return {
        ...base,
        daily: dyn.schedule.time,
        ...(dyn.schedule.timeZone === undefined ? {} : { timeZone: dyn.schedule.timeZone }),
      };
    case "cron":
      return {
        ...base,
        cron: dyn.schedule.expr,
        ...(dyn.schedule.timeZone === undefined ? {} : { timeZone: dyn.schedule.timeZone }),
      };
  }
}

/** How a timer says when it fires, for a person who gave it no description (always within EntityDescription bounds). */
function scheduleText(def: TimerDef): string {
  if (def.every !== undefined) return `every ${String(def.every)}ms`;
  if (def.daily !== undefined) {
    const withTz = def.timeZone === undefined ? `daily ${def.daily}` : `daily ${def.daily} ${def.timeZone}`;
    return withTz.length <= 60 ? withTz : `daily ${def.daily}`;
  }
  if (def.cron !== undefined) {
    const withTz = def.timeZone === undefined ? `cron ${def.cron}` : `cron ${def.cron} ${def.timeZone}`;
    if (withTz.length <= 60) return withTz;
    const withoutTz = `cron ${def.cron}`;
    return withoutTz.length <= 60 ? withoutTz : "cron schedule";
  }
  return `at ${new Date(def.at).toISOString()}`;
}

/** The definition of a timer, whether it came as a definition or as a trigger. */
function defOf(def: TimerOffer): TimerDef {
  return "timer" in def ? def.def : def;
}

/** One static timer, with its rule checked. */
function build(def: TimerDef): Scheduled {
  const id = timerId(def.id);
  const count = [
    def.every !== undefined,
    def.at !== undefined,
    def.daily !== undefined,
    def.cron !== undefined,
  ].filter(Boolean).length;
  if (count === 0) {
    throw new Error(`timer "${id}" says neither "every", "at", "daily" nor "cron": it would never fire`);
  }
  if (count > 1) {
    throw new Error(`timer "${id}" has more than one schedule: one timer has one schedule`);
  }
  let parsedCron: ParsedCron | undefined;
  let normalizedDef: TimerDef = def;
  if (def.every !== undefined) requirePeriod(def.every);
  if (def.at !== undefined) timestamp(def.at);
  if (def.daily !== undefined) {
    parseTimeOfDay(def.daily);
    if (def.timeZone !== undefined) validateTimeZone(def.timeZone);
  }
  if (def.cron !== undefined) {
    parsedCron = parseCron(def.cron);
    if (def.timeZone !== undefined) validateTimeZone(def.timeZone);
    normalizedDef = { ...def, cron: parsedCron.expr };
  }
  const autoDescription = normalizedDef.description === undefined;
  const description = EntityDescription.safeParse(normalizedDef.description ?? scheduleText(normalizedDef));
  if (!description.success) {
    throw new TypeError(`timer "${id}" has a bad description: ${description.error.issues[0]?.message ?? "invalid"}`);
  }
  const missed = normalizedDef.missed ?? DEFAULT_MISSED;
  if (missed !== "once" && missed !== "skip") {
    throw new Error(`timer "${id}" has an unknown missed rule "${String(missed)}"`);
  }
  return {
    id,
    source: "static",
    def: normalizedDef,
    parsedCron,
    description: description.data,
    autoDescription,
    missed,
    overlap: DEFAULT_OVERLAP,
    paused: false,
    errorPaused: false,
    consecutiveFailures: 0,
    generation: 1,
    due: timestamp(0),
    done: false,
    firing: false,
    retryAt: 0,
    armVersion: 0,
    removed: false,
  };
}

/** One dynamic timer built from a folded journal record. */
function buildDynamic(dyn: DynamicTimerRecord): Scheduled {
  const def = defFromDynamic(dyn);
  const base = build(def);
  return {
    ...base,
    source: "dynamic",
    overlap: dyn.overlap,
    autoPauseAfter: dyn.autoPauseAfter,
    paused: dyn.paused,
    errorPaused: dyn.errorPaused,
    consecutiveFailures: dyn.consecutiveFailures,
    lastError: dyn.lastError,
    generation: dyn.generation,
    maxFires: dyn.maxFires,
    expiresAt: dyn.expiresAt,
    payload: dyn.payload,
    owner: dyn.owner,
  };
}

/** Derive the explicit `TimerStatus` from live/persisted scheduler state and lifecycle limits. */
function deriveStatus(opts: {
  readonly source: "static" | "dynamic";
  readonly paused: boolean;
  readonly errorPaused: boolean;
  readonly done: boolean;
  readonly due: number | undefined;
  readonly isOneShot: boolean;
  readonly fireCount: number;
  readonly lastFiring: string | null;
  readonly maxFires?: number;
  readonly expiresAt?: number;
}): TimerStatus {
  if (opts.paused) return opts.errorPaused ? "error_paused" : "paused";
  if (!opts.done && opts.due !== undefined) return "active";
  if (opts.source === "dynamic" && opts.maxFires !== undefined && opts.fireCount >= opts.maxFires) {
    return "completed";
  }
  if (opts.isOneShot) {
    const fired = opts.source === "dynamic" ? opts.fireCount > 0 : opts.lastFiring !== null;
    return fired ? "completed" : "expired";
  }
  if (opts.source === "dynamic" && opts.expiresAt !== undefined) {
    return "expired";
  }
  return "completed";
}

/** A period is a positive whole number of milliseconds: the moments it makes are timestamps. */
function requirePeriod(ms: number): void {
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new TypeError(
      `a timer period must be a positive whole number of milliseconds, got ${String(ms)}`,
    );
  }
}

/** The first moment a timer is due, when the plugin does not know one yet. */
function firstDue(entry: Scheduled, now: Timestamp): Timestamp | undefined {
  const { def } = entry;
  if (def.every !== undefined) return timestamp(now + def.every);
  if (def.daily !== undefined) return timestamp(nextTimeOfDayInZone(def.daily, now, def.timeZone));
  if (def.cron !== undefined) {
    const parsed = entry.parsedCron ?? parseCron(def.cron);
    const due = nextCronDue(parsed, now, def.timeZone);
    return due === undefined ? undefined : timestamp(due);
  }
  return timestamp(def.at as number);
}

/** Initial `{ due, done }` for a newly scheduled or unpersisted timer. */
function initialState(entry: Scheduled, now: Timestamp, fireCount: number): { due: number; done: boolean } {
  if (entry.source === "dynamic" && entry.maxFires !== undefined && fireCount >= entry.maxFires) {
    return { due: now, done: true };
  }
  const due = firstDue(entry, now);
  if (due === undefined) return { due: now, done: true };
  if (entry.source === "dynamic" && entry.expiresAt !== undefined && due > entry.expiresAt) {
    return { due: now, done: true };
  }
  return { due, done: false };
}

/** Next `{ due, done }` when resuming a paused timer from `now`, strictly avoiding missed pause bursts. */
function resumedState(entry: Scheduled, now: Timestamp, fireCount: number): { due: number; done: boolean } {
  if (entry.source === "dynamic" && entry.maxFires !== undefined && fireCount >= entry.maxFires) {
    return { due: now, done: true };
  }
  let due: Timestamp | undefined;
  if (entry.def.at !== undefined) {
    // A one-shot timer whose moment passed while paused does not burst on resume.
    due = entry.def.at > now ? timestamp(entry.def.at) : undefined;
  } else {
    due = nextDue(entry, now);
  }
  if (due === undefined) return { due: now, done: true };
  if (entry.source === "dynamic" && entry.expiresAt !== undefined && due > entry.expiresAt) {
    return { due: now, done: true };
  }
  return { due, done: false };
}

/**
 * Where a saved schedule stands, unless the due it points at already fired.
 *
 * The schedule is remembered after the firing is written, so a host that died in between left a
 * schedule pointing at a due the journal already holds. That due is settled: the timer goes on
 * exactly as the tick that wrote the firing would have, from the moment the firing carries.
 */
function settle(
  entry: Scheduled,
  saved: ScheduleEntry,
  journal: JournalReader | undefined,
  ids: IdIndex<"firing">,
  fireCount: number,
): Pick<ScheduleEntry, "due" | "done"> {
  let { due, done } = { due: saved.due, done: saved.done };
  if (entry.source === "dynamic" && entry.maxFires !== undefined && fireCount >= entry.maxFires) {
    return { due, done: true };
  }
  while (!done) {
    const firing = journal?.get(recordId(firingId(ids, entry.id, timestamp(due))));
    const skipRec = firing === undefined ? journal?.get(skippedId(entry.id, due)) : undefined;
    const settledRow = firing ?? skipRec;
    if (settledRow === undefined) break;
    const at = (settledRow.data as { at: number }).at;
    const following = nextDue(entry, timestamp(at));
    if (
      following === undefined ||
      (entry.source === "dynamic" && entry.expiresAt !== undefined && following > entry.expiresAt)
    ) {
      done = true;
    } else if (following > due) {
      due = following;
    } else {
      break;
    }
  }
  if (!done && entry.source === "dynamic" && entry.expiresAt !== undefined && due > entry.expiresAt) {
    done = true;
  }
  return { due, done };
}

/**
 * The next moment a timer is due, given the moment it fired.
 *
 * A timer that fires once has no next due: the answer is undefined, and the timer is done.
 */
function nextDue(entry: Scheduled, now: Timestamp): Timestamp | undefined {
  const { def } = entry;
  if (def.every !== undefined) return timestamp(now + def.every);
  if (def.daily !== undefined) return timestamp(nextTimeOfDayInZone(def.daily, now, def.timeZone));
  if (def.cron !== undefined) {
    const parsed = entry.parsedCron ?? parseCron(def.cron);
    const due = nextCronDue(parsed, now, def.timeZone);
    return due === undefined ? undefined : timestamp(due);
  }
  return undefined;
}

/** What the plugin remembers about its timers. */
function remember(db: PluginDb, running: readonly Scheduled[]): void {
  if (running.length === 0 || !db.open) return;
  db.transaction((tx) => {
    for (const entry of running) {
      const row = {
        id: entry.id,
        due: entry.due,
        done: entry.done ? 1 : 0,
        schedule: scheduleKey(entry.def),
      };
      tx.insert(timerSchedules)
        .values(row)
        .onConflictDoUpdate({
          target: timerSchedules.id,
          set: { due: row.due, done: row.done, schedule: row.schedule },
        })
        .run();
    }
  });
}

/** Remove a deleted dynamic timer's persisted row from `timer_schedules`. */
function forget(db: PluginDb, id: string): void {
  if (!db.open) return;
  db.client.delete(timerSchedules).where(eq(timerSchedules.id, id)).run();
}

/** A stored record that cannot be what it says it is: it is left out, and the log says so. */
function skipped(what: string, key: unknown): void {
  console.error(`niwa: ${what} with the sleep key ${JSON.stringify(key)} is skipped: a sleep key is a non-empty string without whitespace`);
}

const LEDGER_RECORD_TYPES = [
  TimerFired.name,
  TimerCreated.name,
  TimerUpdated.name,
  TimerPaused.name,
  TimerRemoved.name,
  WF_RUN_REQUESTED,
  WF_RUN_STARTED,
  WF_RUN_FINISHED,
  WF_RUN_SUPERSEDED,
];

interface FiringLink {
  readonly timer: string;
  readonly incarnation: number;
}

interface ManualFiringReceipt {
  readonly id: string;
  readonly due: number;
  readonly at: number;
}

function extractOutcomeError(outcome: Record<string, unknown>, runId: string): string {
  const rawError = outcome.error;
  if (typeof rawError === "string" && rawError.trim().length > 0) return rawError.trim();
  if (rawError !== null && typeof rawError === "object") {
    const msg = (rawError as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
  }
  const msg = outcome.message;
  if (typeof msg === "string" && msg.trim().length > 0) return msg.trim();
  return `workflow run ${runId} failed`;
}

/**
 * Unified catch-up ledger over the journal: tracks issued firing IDs, latest firing per timer,
 * active dynamic timer state, schedule generation, manual idempotency keys, and triggered
 * workflow run lifecycle (active overlap + consecutive failure counts) in O(delta) per call.
 */
class TimerLedger {
  private cursor = seq(0);
  private readonly entries: Array<{ id: string; seed: string }> = [];
  private readonly latest = new Map<string, { id: string; due: number }>();
  private readonly dynamics = new Map<string, DynamicTimerRecord>();
  private readonly removed = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly incarnations = new Map<string, number>();
  private readonly manualKeys = new Map<string, Map<string, ManualFiringReceipt>>();
  private readonly firingToTimer = new Map<string, FiringLink>();
  private readonly runToTimer = new Map<string, FiringLink>();
  private readonly activeRuns = new Map<string, Set<string>>();
  private readonly finishedRuns = new Set<string>();

  constructor(private readonly journal: () => JournalReader | undefined) {}

  /** The ids issued to the firings, with the seeds they came from, in the order of the journal. */
  issued(): readonly { id: string; seed: string }[] {
    this.catchUp();
    return this.entries;
  }

  /** The id of the latest firing of a timer: the one with the greatest due. */
  latestOf(timer: string): string | undefined {
    this.catchUp();
    return this.latest.get(timer)?.id;
  }

  /** Active dynamic timers currently defined in the journal. */
  dynamicEntries(): readonly DynamicTimerRecord[] {
    this.catchUp();
    return [...this.dynamics.values()];
  }

  /** Lookup one active dynamic timer by name. */
  dynamicByName(name: string): DynamicTimerRecord | undefined {
    this.catchUp();
    return this.dynamics.get(name);
  }

  /** Current scheduled firing count for an active dynamic timer. */
  fireCountOf(name: string): number {
    this.catchUp();
    return this.dynamics.get(name)?.fireCount ?? 0;
  }

  /** Lookup an earlier manual firing receipt by `(timer, requestKey)` in the current incarnation. */
  manualFiringOf(timer: string, requestKey: string): ManualFiringReceipt | undefined {
    this.catchUp();
    return this.manualKeys.get(timer)?.get(requestKey);
  }

  /** One unfinished workflow run triggered by `timer` in its current incarnation, if any. */
  activeRunOf(timer: string): string | undefined {
    this.catchUp();
    const runs = this.activeRuns.get(timer);
    if (runs === undefined || runs.size === 0) return undefined;
    return runs.values().next().value;
  }

  /** Dynamic timers that have reached `autoPauseAfter` consecutive failures and are not yet `error_paused`. */
  timersNeedingAutoPause(): TimerId[] {
    this.catchUp();
    const due: TimerId[] = [];
    for (const dyn of this.dynamics.values()) {
      if (
        dyn.autoPauseAfter !== undefined &&
        dyn.consecutiveFailures >= dyn.autoPauseAfter &&
        !dyn.errorPaused
      ) {
        due.push(dyn.name);
      }
    }
    return due;
  }

  /** Names of dynamic timers removed in the journal and not recreated. */
  removedNames(): ReadonlySet<string> {
    this.catchUp();
    return this.removed;
  }

  private resolveTimerLinkForRun(row: StoredRecord, data: Record<string, unknown>): FiringLink | undefined {
    if (typeof data.trigger === "string") {
      const byTrigger = this.firingToTimer.get(data.trigger);
      if (byTrigger !== undefined) return byTrigger;
    }
    const args = data.args;
    if (args !== null && typeof args === "object" && !Array.isArray(args)) {
      const a = args as { id?: unknown; type?: unknown; data?: unknown };
      if (typeof a.id === "string") {
        const byArgId = this.firingToTimer.get(a.id);
        if (byArgId !== undefined) return byArgId;
      }
      if (a.type === TimerFired.name && a.data !== null && typeof a.data === "object") {
        const timerName = (a.data as { timer?: unknown }).timer;
        if (typeof timerName === "string") {
          const dyn = this.dynamics.get(timerName);
          if (dyn !== undefined) return { timer: timerName, incarnation: dyn.incarnation };
        }
      }
    }
    if (row.cause !== null) {
      const byCause = this.firingToTimer.get(String(row.cause));
      if (byCause !== undefined) return byCause;
    }
    const byRoot = this.firingToTimer.get(String(row.root));
    if (byRoot !== undefined) return byRoot;
    if (typeof data.resumedFrom === "string") {
      const byPrev = this.runToTimer.get(data.resumedFrom);
      if (byPrev !== undefined) return byPrev;
    }
    if (typeof data.continuedFrom === "string") {
      const byCont = this.runToTimer.get(data.continuedFrom);
      if (byCont !== undefined) return byCont;
    }
    return undefined;
  }

  private addActiveRun(link: FiringLink, runId: string): void {
    if (this.finishedRuns.has(runId)) return;
    const dyn = this.dynamics.get(link.timer);
    if (dyn === undefined || dyn.incarnation !== link.incarnation) return;
    let runs = this.activeRuns.get(link.timer);
    if (runs === undefined) {
      runs = new Set();
      this.activeRuns.set(link.timer, runs);
    }
    runs.add(runId);
  }

  private removeActiveRun(timer: string, runId: string): void {
    const runs = this.activeRuns.get(timer);
    if (runs === undefined) return;
    runs.delete(runId);
    if (runs.size === 0) this.activeRuns.delete(timer);
  }

  private catchUp(): void {
    const journal = this.journal();
    if (journal === undefined) return;
    if (journal.last() < this.cursor) {
      this.cursor = seq(0);
      this.entries.length = 0;
      this.latest.clear();
      this.dynamics.clear();
      this.removed.clear();
      this.generations.clear();
      this.incarnations.clear();
      this.manualKeys.clear();
      this.firingToTimer.clear();
      this.runToTimer.clear();
      this.activeRuns.clear();
      this.finishedRuns.clear();
    }
    for (const row of journal.since(this.cursor, LEDGER_RECORD_TYPES)) {
      switch (row.type) {
        case TimerFired.name: {
          const data = row.data as TimerFiredData;
          const id = String(row.id);
          const dyn = this.dynamics.get(data.timer);
          const isManual = data.triggerSource === "manual";
          let seed: string;
          if (isManual) {
            if (typeof data.requestKey === "string" && data.requestKey.length > 0) {
              const inc = dyn?.incarnation ?? this.incarnations.get(data.timer) ?? 1;
              seed = manualKeySeed(data.timer, inc, data.requestKey);
              let keys = this.manualKeys.get(data.timer);
              if (keys === undefined) {
                keys = new Map();
                this.manualKeys.set(data.timer, keys);
              }
              if (!keys.has(data.requestKey)) {
                keys.set(data.requestKey, { id, due: data.due, at: data.at });
              }
            } else {
              seed = id;
            }
          } else {
            seed = firingSeed(data.timer, data.due);
            if (dyn !== undefined) dyn.fireCount += 1;
          }
          this.entries.push({ id, seed });
          const last = this.latest.get(data.timer);
          if (last === undefined || data.due >= last.due) this.latest.set(data.timer, { id, due: data.due });
          if (dyn !== undefined) {
            this.firingToTimer.set(id, { timer: data.timer, incarnation: dyn.incarnation });
          }
          break;
        }
        case TimerCreated.name: {
          const parsed = TimerCreated.schema.safeParse(row.data);
          if (!parsed.success) break;
          const d = parsed.data;
          const generation = (this.generations.get(d.name) ?? 0) + 1;
          const incarnation = (this.incarnations.get(d.name) ?? 0) + 1;
          const dyn: DynamicTimerRecord = {
            name: d.name,
            description: d.description,
            schedule: d.schedule,
            missed: d.missed ?? DEFAULT_MISSED,
            overlap: d.overlap ?? DEFAULT_OVERLAP,
            autoPauseAfter: d.autoPauseAfter,
            maxFires: d.maxFires,
            expiresAt: d.expiresAt,
            payload: d.payload,
            owner: d.owner,
            paused: false,
            errorPaused: false,
            consecutiveFailures: 0,
            fireCount: 0,
            generation,
            incarnation,
            createdAt: d.at,
            updatedAt: d.at,
          };
          // Validate defensively so a malformed journal record cannot break catch-up.
          try {
            buildDynamic(dyn);
            this.generations.set(d.name, generation);
            this.incarnations.set(d.name, incarnation);
            this.dynamics.set(d.name, dyn);
            this.removed.delete(d.name);
            this.latest.delete(d.name);
            this.manualKeys.delete(d.name);
            this.activeRuns.delete(d.name);
          } catch (error) {
            console.error(
              `niwa: skipping malformed timer.created "${d.name}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          break;
        }
        case TimerUpdated.name: {
          const parsed = TimerUpdated.schema.safeParse(row.data);
          if (!parsed.success) break;
          const d = parsed.data;
          const existing = this.dynamics.get(d.name);
          if (existing === undefined) break;
          const scheduleChanged =
            d.schedule !== undefined && stableJson(d.schedule) !== stableJson(existing.schedule);
          const nextGeneration = scheduleChanged ? existing.generation + 1 : existing.generation;
          const next: DynamicTimerRecord = {
            ...existing,
            ...(d.description === undefined ? {} : { description: d.description === null ? undefined : d.description }),
            ...(d.schedule === undefined ? {} : { schedule: d.schedule }),
            ...(d.missed === undefined ? {} : { missed: d.missed }),
            ...(d.overlap === undefined ? {} : { overlap: d.overlap }),
            ...(d.autoPauseAfter === undefined
              ? {}
              : { autoPauseAfter: d.autoPauseAfter === null ? undefined : d.autoPauseAfter }),
            ...(d.maxFires === undefined ? {} : { maxFires: d.maxFires === null ? undefined : d.maxFires }),
            ...(d.expiresAt === undefined ? {} : { expiresAt: d.expiresAt === null ? undefined : d.expiresAt }),
            ...(d.payload === undefined ? {} : { payload: d.payload === null ? undefined : d.payload }),
            generation: nextGeneration,
            updatedAt: d.at,
          };
          try {
            buildDynamic(next);
            this.generations.set(d.name, nextGeneration);
            this.dynamics.set(d.name, next);
          } catch (error) {
            console.error(
              `niwa: skipping malformed timer.updated "${d.name}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          break;
        }
        case TimerPaused.name: {
          const parsed = TimerPaused.schema.safeParse(row.data);
          if (!parsed.success) break;
          const d = parsed.data;
          const existing = this.dynamics.get(d.name);
          if (existing === undefined) break;
          existing.paused = d.paused;
          existing.updatedAt = d.at;
          if (d.paused) {
            if (d.reason === "error_paused") existing.errorPaused = true;
            else if (d.reason === "manual") existing.errorPaused = false;
          } else {
            existing.errorPaused = false;
            existing.consecutiveFailures = 0;
            existing.lastError = undefined;
            existing.resumedAt = d.at;
          }
          break;
        }
        case TimerRemoved.name: {
          const parsed = TimerRemoved.schema.safeParse(row.data);
          if (!parsed.success) break;
          this.dynamics.delete(parsed.data.name);
          this.latest.delete(parsed.data.name);
          this.manualKeys.delete(parsed.data.name);
          this.activeRuns.delete(parsed.data.name);
          this.removed.add(parsed.data.name);
          break;
        }
        case WF_RUN_REQUESTED:
        case WF_RUN_STARTED: {
          if (row.data === null || typeof row.data !== "object" || Array.isArray(row.data)) break;
          const data = row.data as Record<string, unknown>;
          const runId = typeof data.run === "string" && data.run.length > 0 ? data.run : undefined;
          if (runId === undefined) break;
          let link = this.runToTimer.get(runId);
          if (link === undefined) {
            link = this.resolveTimerLinkForRun(row, data);
            if (link !== undefined) this.runToTimer.set(runId, link);
          }
          if (link !== undefined) this.addActiveRun(link, runId);
          break;
        }
        case WF_RUN_SUPERSEDED: {
          if (row.data === null || typeof row.data !== "object" || Array.isArray(row.data)) break;
          const data = row.data as Record<string, unknown>;
          const runId = typeof data.run === "string" && data.run.length > 0 ? data.run : undefined;
          const by = typeof data.by === "string" && data.by.length > 0 ? data.by : undefined;
          if (runId === undefined) break;
          const link = this.runToTimer.get(runId);
          if (link !== undefined) {
            this.removeActiveRun(link.timer, runId);
            if (by !== undefined && !this.runToTimer.has(by)) {
              this.runToTimer.set(by, link);
            }
          }
          break;
        }
        case WF_RUN_FINISHED: {
          if (row.data === null || typeof row.data !== "object" || Array.isArray(row.data)) break;
          const data = row.data as Record<string, unknown>;
          const runId = typeof data.run === "string" && data.run.length > 0 ? data.run : undefined;
          if (runId === undefined || this.finishedRuns.has(runId)) break;
          this.finishedRuns.add(runId);
          const link = this.runToTimer.get(runId);
          if (link === undefined) break;
          this.removeActiveRun(link.timer, runId);
          const dyn = this.dynamics.get(link.timer);
          if (dyn === undefined || dyn.incarnation !== link.incarnation) break;
          const outcome = data.outcome;
          if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) break;
          const status = (outcome as { status?: unknown }).status;
          if (status === "done" || status === "completed" || status === "ok") {
            dyn.consecutiveFailures = 0;
            dyn.lastError = undefined;
          } else if (status === "failed" || status === "errored" || status === "error") {
            dyn.consecutiveFailures += 1;
            dyn.lastError = extractOutcomeError(outcome as Record<string, unknown>, runId);
          }
          break;
        }
      }
      this.cursor = row.seq;
    }
  }
}

/**
 * Write a `timer.skipped` record for a due skipped due to overlap or pause policy.
 */
async function emitSkipped(
  ctx: ServiceContext,
  entry: Scheduled,
  due: Timestamp,
  at: Timestamp,
  reason: TimerSkipReason,
  activeRun: string | undefined,
  journal: JournalReader | undefined,
  stopped: () => boolean,
): Promise<boolean> {
  const id = skippedId(entry.id, due);
  if (journal?.get(id) !== undefined) return true;
  const data: TimerSkippedData = {
    timer: entry.id,
    due,
    at,
    reason,
    ...(activeRun === undefined ? {} : { activeRun }),
  };
  try {
    await ctx.emit(TimerSkipped, data, { id });
    return true;
  } catch (error) {
    if (error instanceof IntegrityError) return true;
    if (stopped()) return false;
    console.error(
      `niwa: the timer "${entry.id}" could not write its skip record, it is tried again: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}

/**
 * Write the firing of one timer.
 *
 * The id is the one of the timer and the due, so a firing written twice is the same record. The
 * answer is whether the firing is in the journal: only then may the timer go on to its next due.
 */
async function fire(
  ctx: ServiceContext,
  entry: Scheduled,
  due: Timestamp,
  at: Timestamp,
  fireCount: number | undefined,
  journal: JournalReader | undefined,
  ids: IdIndex<"firing">,
  stopped: () => boolean,
): Promise<boolean> {
  const id = recordId(firingId(ids, entry.id, due));
  // The firing carries the moment it was written, so a second write of it is not the same
  // content: the one that is already in the journal is the firing, and it is not written again.
  if (journal?.get(id) !== undefined) return true;
  const data: TimerFiredData =
    entry.source === "static"
      ? { timer: entry.id, due, at }
      : {
          timer: entry.id,
          due,
          at,
          ...(entry.payload === undefined ? {} : { payload: entry.payload }),
          ...(fireCount === undefined ? {} : { fireCount }),
          ...(entry.owner === undefined ? {} : { owner: entry.owner }),
        };
  try {
    await ctx.emit(TimerFired, data, { id });
    return true;
  } catch (error) {
    if (error instanceof IntegrityError) return true; // written in the meantime
    if (stopped()) return false; // the host is closing
    console.error(
      `niwa: the timer "${entry.id}" could not write its firing, it is tried again: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
}
