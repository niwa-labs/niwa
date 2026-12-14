/**
 * Surface source, glance slices, and UI module manifest for `@niwa-labs/timer`.
 *
 * Pure server module (zero React imports):
 * - Exposes `timers.source` with keyed invalidation + live in-memory scheduler listener.
 * - Enforces owner vs dynamic-owner visibility strictly in `visible(auth, row)` before counting.
 * - Exposes `timers.next` (with `fire` time measure & `nextChangeAt`) and `timers.errors`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { Principal } from "@niwa-labs/core";
import {
  defineSlice,
  defineSource,
  defineUiModule,
  target,
  type Change,
  type Commit,
  type Dispose,
  type Item,
  type Measure,
  type ReadContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/surface/contract";

import {
  TimerCreated,
  TimerFired,
  TimerPaused,
  TimerRemoved,
  TimerSkipped,
  TimerUpdated,
  type TimerEntity,
  type TimerSchedule,
  type TimerStatus,
} from "./records.ts";

const WF_RUN_FINISHED = "workflow.run.finished";

const NAMED_TIMER_RECORDS = new Set<string>([
  TimerCreated.name,
  TimerUpdated.name,
  TimerPaused.name,
  TimerRemoved.name,
]);

const FIRED_TIMER_RECORDS = new Set<string>([TimerFired.name, TimerSkipped.name]);

export interface TimerSurfaceRow {
  readonly name: string;
  readonly description?: string;
  readonly schedule: TimerSchedule;
  readonly status: TimerStatus;
  readonly nextDue: number | null;
  readonly source: "static" | "dynamic";
  readonly owner?: Principal;
  readonly consecutiveFailures: number;
  readonly lastError?: string;
  readonly autoPauseAfter?: number;
  readonly fireCount?: number;
  readonly maxFires?: number;
}

export interface TimerSafeRow {
  readonly name: string;
  readonly description?: string;
  readonly schedule: TimerSchedule;
  readonly status: TimerStatus;
  readonly nextDue: number | null;
  readonly source: "static" | "dynamic";
  readonly owner?: Principal;
  readonly consecutiveFailures: number;
  readonly lastError?: string;
  readonly autoPauseAfter?: number;
  readonly fireCount?: number;
  readonly maxFires?: number;
  readonly redacted: boolean;
}

export function timerRowFromEntity(entity: TimerEntity): TimerSurfaceRow {
  return {
    name: String(entity.name),
    ...(entity.description === undefined ? {} : { description: entity.description }),
    schedule: entity.schedule,
    status: entity.status,
    nextDue: entity.nextDue,
    source: entity.source ?? "static",
    ...(entity.owner === undefined ? {} : { owner: entity.owner }),
    consecutiveFailures: entity.consecutiveFailures ?? 0,
    ...(entity.lastError === undefined ? {} : { lastError: entity.lastError }),
    ...(entity.autoPauseAfter === undefined ? {} : { autoPauseAfter: entity.autoPauseAfter }),
    ...(entity.fireCount === undefined ? {} : { fireCount: entity.fireCount }),
    ...(entity.maxFires === undefined ? {} : { maxFires: entity.maxFires }),
  };
}

function samePrincipal(a: Principal | undefined, b: { readonly kind: string; readonly id: string }): boolean {
  if (a === undefined) return false;
  return a.kind === b.kind && String(a.id) === b.id;
}

function canViewTimer(auth: ReadContext, row: TimerSurfaceRow): boolean {
  if (auth.isOwner) return true;
  const hasRead = auth.canCall("timer.list") || auth.canCall("timer.get", row.name);
  if (!hasRead) return false;
  if (row.source !== "dynamic") return false;
  return samePrincipal(row.owner, auth.principal);
}

function displayTitle(row: TimerSafeRow): string {
  if (row.redacted) return "Таймер";
  return row.description && row.description.trim().length > 0 ? row.description : row.name;
}

export interface TimerSurfaceDeps {
  readonly listAll: () => readonly TimerSurfaceRow[];
  readonly findByName: (name: string) => TimerSurfaceRow | undefined;
  readonly subscribe?: (listener: (keys?: readonly string[], generation?: number) => void) => Dispose;
  readonly generation?: () => number;
}

/** Build the timer `Source`, `timers.next` + `timers.errors` slices, and `timers` UI module manifest. */
export function createTimersSurface(deps: TimerSurfaceDeps): {
  readonly source: Source<string, TimerSurfaceRow, TimerSafeRow>;
  readonly slices: readonly SliceSpec<TimerSafeRow>[];
  readonly uiModule: UiModule;
} {
  const source = defineSource<string, TimerSurfaceRow, TimerSafeRow>({
    id: "timers.source",
    warmPartitions: ["default"],
    key: (row) => row.name,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;
      for (const record of commit.records) {
        if (NAMED_TIMER_RECORDS.has(record.type)) {
          const name = (record.data as { readonly name?: unknown } | undefined)?.name;
          if (typeof name === "string" && name.length > 0) keys.add(name);
          else needsReset = true;
        } else if (FIRED_TIMER_RECORDS.has(record.type)) {
          const timer = (record.data as { readonly timer?: unknown } | undefined)?.timer;
          if (typeof timer === "string" && timer.length > 0) keys.add(timer);
          else needsReset = true;
        } else if (record.type === WF_RUN_FINISHED) {
          // A triggered workflow run finishing can update consecutiveFailures / lastError on its timer.
          needsReset = true;
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const rows = [...deps.listAll()];
      const gen = deps.generation?.() ?? 0;
      return { rows, rev: `timers:${String(at.seq)}:${String(gen)}:${String(rows.length)}`, observedAt: at.at };
    },
    lookup(keys, at) {
      const rows: TimerSurfaceRow[] = [];
      for (const key of keys) {
        const found = deps.findByName(key);
        if (found !== undefined) rows.push(found);
      }
      const gen = deps.generation?.() ?? 0;
      return { rows, rev: `timers:${String(at.seq)}:${String(gen)}`, observedAt: at.at };
    },
    ...(deps.subscribe === undefined
      ? {}
      : {
          listen(emit) {
            return deps.subscribe!((keys, generation) => {
              const change: Change<string> =
                keys !== undefined && keys.length > 0
                  ? { kind: "keys", keys }
                  : { kind: "reset", partition: "default" };
              emit(change, generation ?? deps.generation?.() ?? 0);
            });
          },
        }),
    ...(deps.generation === undefined ? {} : { generation: deps.generation }),
    visible(auth: ReadContext, row: TimerSurfaceRow): TimerSafeRow | null {
      if (!canViewTimer(auth, row)) return null;
      if (auth.audience === "publicLine") {
        return {
          name: row.name,
          schedule: row.schedule,
          status: row.status,
          nextDue: row.nextDue,
          source: row.source,
          consecutiveFailures: row.consecutiveFailures,
          ...(row.autoPauseAfter === undefined ? {} : { autoPauseAfter: row.autoPauseAfter }),
          ...(row.fireCount === undefined ? {} : { fireCount: row.fireCount }),
          ...(row.maxFires === undefined ? {} : { maxFires: row.maxFires }),
          redacted: true,
        };
      }
      return { ...row, redacted: false };
    },
    nextChangeAt(row, now) {
      if (row.status !== "active" || row.nextDue === null) return undefined;
      return row.nextDue > now ? row.nextDue : undefined;
    },
  });

  const nextSlice = defineSlice<TimerSafeRow>({
    id: "timers.next",
    source,
    title: "Таймеры",
    more: target.screen("timers.list"),
    scopeMode: "global",
    select(row) {
      return row.status === "active" && row.nextDue !== null;
    },
    project(row): Item | null {
      if (row.nextDue === null) return null;
      const measures: Measure[] = [{ kind: "time", at: row.nextDue, meaning: "fire" }];
      return {
        id: `timer/next/${row.name}`,
        subject: { kind: "timer", id: row.name },
        severity: "info",
        short: row.redacted ? "Таймер" : row.name,
        title: displayTitle(row),
        origin: "system",
        measures,
        open: target.screen("timers.list", { name: row.name }),
        commands: row.source === "dynamic" ? ["timer.trigger", "timer.pause"] : [],
        nextChangeAt: row.nextDue,
        sortAt: row.nextDue,
      };
    },
  });

  const errorsSlice = defineSlice<TimerSafeRow>({
    id: "timers.errors",
    source,
    title: "Ошибки таймеров",
    more: target.screen("timers.list", { tab: "paused" }),
    scopeMode: "global",
    globalUrgent: true,
    select(row) {
      return row.status === "error_paused" || row.consecutiveFailures > 0 || row.lastError !== undefined;
    },
    project(row): Item {
      const errorPaused = row.status === "error_paused";
      const failures = Math.max(1, row.consecutiveFailures);
      const subtitle = row.redacted
        ? undefined
        : row.lastError
          ? `Ошибок подряд: ${String(failures)} · ${row.lastError}`
          : `Ошибок подряд: ${String(failures)}`;
      return {
        id: `timer/error/${row.name}`,
        subject: { kind: "timer", id: row.name },
        severity: errorPaused ? "urgent" : "act",
        short: errorPaused ? "Остановлен по ошибкам" : "Ошибки таймера",
        title: displayTitle(row),
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures: [
          {
            kind: "count",
            value: failures,
            ...(row.autoPauseAfter === undefined ? {} : { total: row.autoPauseAfter }),
            label: "ошибок",
          },
        ],
        open: target.screen("timers.list", { name: row.name, tab: "paused" }),
        commands: row.source === "dynamic" ? ["timer.resume", "timer.trigger"] : [],
      };
    },
  });

  return {
    source,
    slices: [nextSlice, errorsSlice],
    uiModule: timersUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/timer`. */
export function timersUiModule(): UiModule {
  return defineUiModule({
    id: "timers",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "timers.list",
        title: "Таймеры",
        params: z.object({
          tab: z.enum(["all", "active", "paused", "finished"]).optional(),
          name: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["timer.create", "timer.trigger", "timer.pause", "timer.resume", "timer.remove"],
        description: "Расписание таймеров, предпросмотр срабатываний и ожидающие шаги",
      },
    ],
  });
}
