/** The faults of the modules: what could not be loaded, and what failed while a page was drawn. */

import { useAction, useCall, useViewer, type PluginFault } from "@niwa-labs/cockpit-sdk";
import { Button, IdChip } from "@niwa-labs/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useSyncExternalStore } from "react";
import { z } from "zod";

/** A list of faults that components can read and anything can add to. */
export class FaultLog {
  #faults: readonly PluginFault[];
  readonly #listeners = new Set<() => void>();

  constructor(initial: readonly PluginFault[] = []) {
    this.#faults = initial;
  }

  add(fault: PluginFault): void {
    // The same failure drawn again is one fault.
    if (this.#faults.some((one) => one.plugin === fault.plugin && one.phase === fault.phase && one.place === fault.place && one.message === fault.message)) return;
    this.#faults = [...this.#faults, fault];
    for (const listener of this.#listeners) listener();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly snapshot = (): readonly PluginFault[] => this.#faults;
}

export const FaultsContext = createContext<FaultLog>(new FaultLog());

export function useFaults(): readonly PluginFault[] {
  const log = useContext(FaultsContext);
  return useSyncExternalStore(log.subscribe, log.snapshot, log.snapshot);
}

const moveInvocationAction = {
  name: "niwa.invocation.move",
  input: z.union([z.object({ invocation: z.string() }), z.object({ all: z.literal(true) })]),
  output: z.unknown(),
} as const;

const readInvocationRecordsAction = {
  name: "niwa.records.read",
  input: z.object({ types: z.array(z.string()) }),
  output: z.object({
    records: z.array(
      z.object({
        type: z.string(),
        data: z.unknown().optional(),
      }),
    ),
  }),
} as const;

const openRequestsAction = {
  name: "request.open",
  input: z.object({}),
  output: z.object({
    requests: z.array(z.record(z.string(), z.unknown())),
  }),
} as const;

export type VersionPausedInvocation = {
  invocation: string;
  reason: string;
  key?: string | undefined;
};

const INVOCATION_EVENTS = {
  types: ["niwa.invocation.state", "niwa.invocation.moved", "niwa.invocation.resolved"],
};

function isVersionUnavailable(reason: unknown): reason is string {
  return typeof reason === "string" && reason.includes("plugin version unavailable");
}

export function unavailableInvocationsFromRecords(
  records: ReadonlyArray<{ type: string; data?: unknown }>,
): VersionPausedInvocation[] {
  const latest = new Map<string, { state: string; reason?: string | undefined; key?: string | undefined }>();
  for (const record of records) {
    if (record.data === null || typeof record.data !== "object") continue;
    const data = record.data as Record<string, unknown>;
    if (typeof data.invocation !== "string") continue;
    if (record.type === "niwa.invocation.state" && typeof data.state === "string") {
      latest.set(data.invocation, {
        state: data.state,
        ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
        ...(typeof data.key === "string" ? { key: data.key } : {}),
      });
    } else if (record.type === "niwa.invocation.moved") {
      latest.set(data.invocation, { state: "moved" });
    }
  }
  const result: VersionPausedInvocation[] = [];
  for (const [invocation, entry] of latest) {
    if (entry.state === "paused" && isVersionUnavailable(entry.reason)) {
      result.push({
        invocation,
        reason: entry.reason,
        ...(entry.key === undefined ? {} : { key: entry.key }),
      });
    }
  }
  return result;
}

function unavailableInvocationsFromOpen(requests: ReadonlyArray<Record<string, unknown>>): VersionPausedInvocation[] {
  const result: VersionPausedInvocation[] = [];
  for (const entry of requests) {
    if (entry.kind === "paused" && typeof entry.invocation === "string" && isVersionUnavailable(entry.reason)) {
      result.push({
        invocation: entry.invocation,
        reason: entry.reason,
        ...(typeof entry.key === "string" ? { key: entry.key } : {}),
      });
    }
  }
  return result;
}

/** Notice shown when subscription invocations are paused because their plugin version is no longer installed. */
export function PausedPluginVersions() {
  const viewer = useViewer();
  const queryClient = useQueryClient();
  const canReadRecords = viewer.can(readInvocationRecordsAction);
  const canReadOpen = !canReadRecords && viewer.can(openRequestsAction);
  const records = useCall(
    readInvocationRecordsAction,
    { types: ["niwa.invocation.state", "niwa.invocation.moved"] },
    { enabled: canReadRecords, refreshOn: INVOCATION_EVENTS },
  );
  const open = useCall(
    openRequestsAction,
    {},
    { enabled: canReadOpen, refreshOn: INVOCATION_EVENTS },
  );
  const move = useAction(moveInvocationAction);

  const paused = canReadRecords
    ? unavailableInvocationsFromRecords(records.data?.records ?? [])
    : canReadOpen
      ? unavailableInvocationsFromOpen(open.data?.requests ?? [])
      : [];

  if (paused.length === 0) return null;

  const canMove = viewer.can(moveInvocationAction);
  const refresh = (): void => void queryClient.invalidateQueries({ queryKey: ["niwa", "call"] });

  return (
    <div data-slot="version-paused-invocations" className="border-b p-2">
      <section
        role="alert"
        aria-label="Приостановленные обработчики"
        className="flex flex-col gap-2 rounded-md border border-dashed px-3 py-2 text-xs"
      >
        <header className="flex flex-wrap items-center gap-2">
          <strong className="font-medium text-foreground">
            Обработчики приостановлены: версия плагина недоступна ({paused.length})
          </strong>
          {canMove && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="ml-auto"
              disabled={move.isPending}
              onClick={() => move.mutate({ all: true }, { onSettled: refresh })}
            >
              Перенести все на текущую версию
            </Button>
          )}
        </header>
        <ul className="flex flex-col gap-1.5">
          {paused.map((item) => (
            <li key={item.invocation} data-slot="version-paused-invocation" className="flex flex-wrap items-center gap-2">
              <IdChip id={item.invocation} short />
              <span className="min-w-0 flex-1 text-muted-foreground wrap-anywhere">{item.reason}</span>
              {canMove && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={move.isPending}
                  onClick={() => move.mutate({ invocation: item.invocation }, { onSettled: refresh })}
                >
                  Перенести на текущую версию
                </Button>
              )}
            </li>
          ))}
        </ul>
        {move.error && (
          <p role="alert" className="text-destructive">
            {move.error.message}
          </p>
        )}
      </section>
    </div>
  );
}
