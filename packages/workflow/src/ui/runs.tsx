/** Runs list screen (`workflow.runs`) grouped by project directory on `@niwa-labs/ui`. */

import { defineScreen, target, useLive, useNiwa, type ScreenComponentProps } from "@niwa-labs/ui";
import { Badge, IdChip, MiniPhaseTrack, StateRing, cn, formatAgo, type WorkState } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import { workflowRuns, type RunEntry, type RunsOutput } from "../actions.ts";
import {
  runCodeTarget,
  runsTarget,
  runTarget,
  WORKFLOW_LIVE_TOPIC,
  workflowLaunchTarget,
} from "./catalogue-actions.ts";
import { groupByDirectory, type RunGroup } from "./groups.ts";
import { NavLink } from "./nav-link.tsx";
import { runEntryWorkState } from "./run-chip.tsx";
import { useViewerSummary } from "./viewer.ts";

type RunsResult = z.infer<typeof RunsOutput>;

/** What a run's state is called in a ring: a paused run waits for a decision. */
export function ringOf(state: RunEntry["state"]): WorkState {
  return state === "paused" ? "waiting" : state === "running" ? "running" : "done";
}

function RunRow({ entry, showCode }: { readonly entry: RunEntry; readonly showCode: boolean }) {
  const requests = entry.requests ?? 0;
  return (
    <li data-slot="run-row" data-state={entry.state} className="flex min-w-0 flex-col gap-1 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <StateRing state={runEntryWorkState(entry)} />
        <NavLink
          to={runTarget(entry.run)}
          className="min-w-0 wrap-anywhere text-sm font-semibold hover:underline focus-visible:underline"
        >
          {entry.name}
        </NavLink>
        {showCode && (entry.sourceSeq !== undefined || entry.workflow !== undefined) && (
          <NavLink
            to={runCodeTarget(entry.run)}
            className="ml-auto shrink-0 text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            Код
          </NavLink>
        )}
      </div>
      {!!entry.phases?.length && <MiniPhaseTrack phases={entry.phases} />}
      <div className="flex min-w-0 flex-wrap items-center gap-2 pl-4 text-xs text-muted-foreground">
        <IdChip id={entry.run} short />
        {requests > 0 && <Badge variant="secondary">Ожидают ответа: {requests}</Badge>}
        <time className="tabular-nums" dateTime={entry.requestedAt}>
          {formatAgo(entry.requestedAt, undefined, "ru")}
        </time>
      </div>
    </li>
  );
}

/** One block: the directory, and the runs started for it. */
export function RunBlock({ group, showCode = false }: { readonly group: RunGroup; readonly showCode?: boolean }) {
  return (
    <section
      data-slot="run-block"
      data-directory={group.directory ?? ""}
      className="min-w-0 rounded-lg border bg-card text-card-foreground"
    >
      <header className="flex min-w-0 flex-col gap-1 border-b px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <h3 className="min-w-0 wrap-anywhere text-sm font-semibold">
            {group.directory === undefined ? "Без проекта" : group.name}
          </h3>
          <span className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums">{group.runs.length}</span>
        </div>
        {group.directory !== undefined && (
          <span className="min-w-0 truncate text-xs text-muted-foreground" title={group.directory}>
            {group.directory}
          </span>
        )}
      </header>
      <ul className="m-0 list-none divide-y px-3">
        {group.runs.map((entry) => (
          <RunRow key={entry.run} entry={entry} showCode={showCode} />
        ))}
      </ul>
    </section>
  );
}

/** The runs grouped by directory. Refreshes live on `workflow.*` notices. */
export function Runs({
  limit = 50,
  timer,
  state,
  workflow,
  directory,
  className,
}: {
  readonly limit?: number;
  readonly timer?: string;
  readonly state?: RunEntry["state"];
  readonly workflow?: string;
  readonly directory?: string;
  readonly className?: string;
}) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const [data, setData] = useState<RunsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [extra, setExtra] = useState<RunEntry[]>([]);
  const [extraCursor, setExtraCursor] = useState<string | undefined>(undefined);
  const [hasLoadedMore, setHasLoadedMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | undefined>(undefined);

  const query = {
    limit,
    ...(timer === undefined ? {} : { timer }),
    ...(state === undefined ? {} : { state }),
    ...(workflow === undefined ? {} : { workflow }),
    ...(directory === undefined ? {} : { directory }),
  };

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await client.call<RunsResult>(workflowRuns.name, query);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client, limit, timer, state, workflow, directory]);

  useEffect(() => {
    setExtra([]);
    setExtraCursor(undefined);
    setHasLoadedMore(false);
    setLoadMoreError(undefined);
    setLoading(true);
    void load();
  }, [load]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    onEvent: () => void load(),
  });

  const filterBanner =
    timer === undefined ? null : (
      <div data-slot="runs-timer-filter" className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant="secondary">Таймер: {timer}</Badge>
        <NavLink to={runsTarget()} className="text-xs text-primary hover:underline">
          Сбросить фильтр
        </NavLink>
      </div>
    );

  if (loading && data === null) {
    return (
      <div data-slot="runs" className={cn("flex min-w-0 flex-col gap-3", className)}>
        {filterBanner}
        <p className="text-sm text-muted-foreground">Загружаю запуски…</p>
      </div>
    );
  }
  if (error !== null && data === null) {
    return (
      <div data-slot="runs" className={cn("flex min-w-0 flex-col gap-3", className)}>
        {filterBanner}
        <p role="alert" className="text-sm text-destructive">
          Не удалось прочитать запуски. {error}
        </p>
      </div>
    );
  }

  const entries = data?.entries ?? [];
  const seen = new Set(entries.map((entry) => entry.run));
  const combined = [...entries, ...extra.filter((entry) => !seen.has(entry.run))];
  const nextCursor = hasLoadedMore ? extraCursor : data?.nextCursor;
  const groups = groupByDirectory(combined);

  if (groups.length === 0) {
    return (
      <div data-slot="runs" className={cn("flex min-w-0 flex-col gap-3", className)}>
        {filterBanner}
        <p className="desk-empty">
          {timer === undefined ? "Запусков пока нет." : `Запусков по таймеру «${timer}» пока нет.`}
        </p>
      </div>
    );
  }

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setLoadMoreError(undefined);
    try {
      const page = await client.call<RunsResult>(workflowRuns.name, { ...query, cursor: nextCursor });
      setExtra((prev) => [...prev, ...page.entries]);
      setExtraCursor(page.nextCursor);
      setHasLoadedMore(true);
    } catch (err) {
      setLoadMoreError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  };

  return (
    <div data-slot="runs" className={cn("flex min-w-0 flex-col gap-3", className)}>
      {filterBanner}
      {groups.map((group) => (
        <RunBlock key={group.directory ?? ""} group={group} showCode={viewer.isOwner} />
      ))}
      {loadMoreError && (
        <p role="alert" className="text-sm text-destructive">
          {loadMoreError}
        </p>
      )}
      {nextCursor && (
        <button
          type="button"
          className="desk-disclose self-start"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore ? "Загружаю…" : "Показать ещё"}
        </button>
      )}
    </div>
  );
}

export interface WorkflowRunsScreenParams extends Record<string, unknown> {
  readonly timer?: string;
  readonly state?: RunEntry["state"];
  readonly workflow?: string;
  readonly directory?: string;
}

function WorkflowRunsView({ params, layout }: ScreenComponentProps<WorkflowRunsScreenParams>) {
  const viewer = useViewerSummary();
  const timer = typeof params.timer === "string" && params.timer.trim() ? params.timer.trim() : undefined;
  return (
    <div className="desk-page" data-slot="workflow-runs-screen">
      <header className="desk-heading">
        <h1>Запуски по проектам</h1>
        {layout !== "pane" && (
          <div className="desk-tools">
            <NavLink to={target.screen("workflow.workflows")}>Каталог сценариев</NavLink>
            {viewer.can("workflow.start") && (
              <NavLink className="desk-primary" to={workflowLaunchTarget()}>
                Запустить сценарий
              </NavLink>
            )}
          </div>
        )}
      </header>
      <Runs
        timer={timer}
        state={params.state}
        workflow={typeof params.workflow === "string" ? params.workflow : undefined}
        directory={typeof params.directory === "string" ? params.directory : undefined}
      />
    </div>
  );
}

export const WorkflowRunsScreen = defineScreen<WorkflowRunsScreenParams>({
  id: "workflow.runs",
  title: "Запуски",
  layouts: ["full", "pane"],
  component: WorkflowRunsView,
});
