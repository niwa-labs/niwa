/** Single run detail screen owning `"run"` (`workflow.run`) on `@niwa-labs/ui`. */

import {
  defineScreen,
  DiscussDraft,
  target,
  useAction,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import {
  Button,
  CopyValue,
  DataValue,
  FileRef,
  formatAgo,
  formatDuration,
  IdChip,
  PhasePlan,
  StateRing,
  type PhasePlanStep,
  type PlanTarget,
} from "@niwa-labs/ui-kit";
import { useState } from "react";

import {
  workflowResume,
  workflowStop,
  type WorkflowInspection as Inspection,
  type WorkflowStep as Step,
} from "../actions.ts";
import type { InspectedSession } from "../contracts.ts";
import { journalRecordTarget, runsTarget, runTarget } from "./catalogue-actions.ts";
import { EntityChipLink, NavLink } from "./nav-link.tsx";
import { planOf, recomputeOf, stepDuration, stepState, stopOf } from "./plan.ts";
import { RunCommands } from "./run-commands.tsx";
import { ringOf } from "./runs.tsx";
import { RunCodeView, SourceCodeDetails, sourceUrlOf } from "./source-view.tsx";
import { InspectedTrack } from "./track.tsx";
import { formatUsageCompact, formatUsageDetail } from "./usage.ts";
import { IsolationMark } from "./isolation-mark.tsx";
import { useWorkflowInspection } from "./use-inspection.ts";
import { useViewerSummary } from "./viewer.ts";

function toStep(step: Step): PhasePlanStep {
  const took = stepDuration(step);
  return {
    id: step.id,
    title: step.label === "" ? step.action : step.label,
    state: stepState(step),
    ...(step.effect === true ? { effect: true } : {}),
    ...(took === undefined && step.reused !== true
      ? {}
      : {
          meta: [
            step.reused === true ? "из предыдущего запуска" : undefined,
            took === undefined ? undefined : formatDuration(took),
          ]
            .filter(Boolean)
            .join(" · "),
        }),
    ...(step.session === undefined && step.prompt === undefined
      ? {}
      : {
          detail: (
            <span className="flex min-w-0 items-center gap-2">
              {step.session === undefined ? null : <EntityChipLink kind="session" id={step.session} short />}
              {step.prompt === undefined ? null : <span className="min-w-0 truncate">{step.prompt}</span>}
            </span>
          ),
        }),
  };
}

function RunSessions({ sessions }: { readonly sessions: readonly InspectedSession[] }) {
  if (sessions.length === 0) return null;
  const ids = new Map(sessions.map(({ id, ref }) => [ref, id]));
  return (
    <section aria-label="Сессии запуска" className="min-w-0 rounded-lg border bg-card text-card-foreground">
      <h3 className="border-b px-3 py-2 text-sm font-semibold">Сессии запуска</h3>
      <ul className="divide-y px-3" data-slot="run-sessions">
        {sessions.map(({ id, ref, parentSession, startedAt, usage }) => {
          const parent = parentSession === undefined ? undefined : ids.get(parentSession);
          return (
            <li key={id} className="flex min-w-0 flex-wrap items-center gap-2 py-2">
              <EntityChipLink kind="session" id={id} />
              <CopyValue value={ref} />
              {parentSession === undefined ? null : (
                <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                  <span className="shrink-0">Запустил</span>
                  {parent === undefined ? (
                    <span className="truncate" title={parentSession}>
                      {parentSession}
                    </span>
                  ) : (
                    <EntityChipLink kind="session" id={parent} />
                  )}
                </span>
              )}
              {usage !== undefined && (
                <span
                  data-slot="session-usage"
                  className="text-xs text-muted-foreground tabular-nums"
                  title={formatUsageDetail(usage)}
                >
                  {formatUsageCompact(usage)}
                </span>
              )}
              <time className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums" dateTime={startedAt}>
                {formatAgo(startedAt, undefined, "ru")}
              </time>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

const CAUSES: Record<string, string> = {
  queued: "Ожидает запуска",
  running: "Выполняется",
  waiting: "Ожидает события",
  "waiting-for-owner": "Ожидает ответа на запрос",
  held: "Запись приостановлена",
  "manual-pause": "Пауза по запросу",
  deadline: "Истёк срок выполнения",
  "handler-version-unavailable": "Версия обработчика недоступна",
  "replay-mismatch": "Журнал расходится с исполняемым кодом",
  "step-failed": "Шаг завершился ошибкой",
  "step-denied": "Шагу отказано в доступе",
  "step-outcome-unknown": "Исход шага неизвестен",
  "workflow-paused": "Сценарий приостановлен",
  "handler-paused": "Обработчик приостановлен",
  completed: "Завершён",
  failed: "Завершён с ошибкой",
  cancelled: "Отменён",
  superseded: "Заменён ревизией",
};

function RunDiagnosis({ diagnosis }: { readonly diagnosis: Inspection["diagnosis"] }) {
  if (diagnosis === undefined) return null;
  const uncertain = diagnosis.uncertainEffects ?? [];
  return (
    <section aria-label="Диагностика запуска" className="rounded-lg border p-3 text-sm">
      <h3 className="font-semibold">{CAUSES[diagnosis.cause] ?? diagnosis.cause}</h3>
      {diagnosis.reason && <p>{diagnosis.reason}</p>}
      {diagnosis.step && (
        <p>
          {diagnosis.step.action} · {diagnosis.step.key} {diagnosis.step.error}
        </p>
      )}
      <NavLink to={journalRecordTarget(diagnosis.record)}>Запись в журнале</NavLink>
      {uncertain.length > 0 && (
        <details>
          <summary>Действия с неопределённым эффектом ({uncertain.length})</summary>
          <ul>
            {uncertain.map(({ key, action, record }) => (
              <li key={record}>
                <NavLink to={journalRecordTarget(record)}>
                  {action} · {key}
                </NavLink>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export interface WorkflowRunScreenParams extends Record<string, unknown> {
  readonly id: string;
  readonly tab?: "overview" | "code";
}

export function RunDetailView({
  run,
  layout = "full",
  tab,
  initialInspection,
}: {
  readonly run: string;
  readonly layout?: "full" | "pane" | "card";
  readonly tab?: "overview" | "code";
  readonly initialInspection?: Inspection;
}) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const nav = useNavigation();
  const [showHistorical, setShowHistorical] = useState(false);
  const [discussOpen, setDiscussOpen] = useState(false);

  const inspection = useWorkflowInspection(run, {
    historical: showHistorical,
    enabled: tab !== "code",
    initial: initialInspection,
  });
  const resume = useAction<{ run: string; from?: string }, unknown>(workflowResume.name);
  const stop = useAction<{ run: string; at?: string }, unknown>(workflowStop.name);

  if (tab === "code") {
    return <RunCodeView run={run} />;
  }

  if (inspection.loading && inspection.data === undefined) {
    return <p className="p-4 text-sm text-muted-foreground">Загружаю запуск…</p>;
  }
  if (inspection.error !== null && inspection.data === undefined) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <p role="alert" className="text-sm text-destructive">
          Не удалось открыть запуск · {inspection.error.message}
        </p>
        <NavLink to={runsTarget()} className="text-sm underline-offset-2 hover:underline">
          Все запуски
        </NavLink>
      </div>
    );
  }
  const data = inspection.data;
  if (data === undefined) {
    return <p className="p-4 text-sm text-muted-foreground">Запуск не найден.</p>;
  }

  const status = data.status ?? { state: "running" as const };
  const origin = data.origin;
  const supersededBy = status.outcome?.status === "superseded" ? status.outcome.by : status.supersededBy;
  const ringState =
    status.outcome?.status === "failed"
      ? "failed"
      : status.outcome?.status === "cancelled" || status.outcome?.status === "superseded"
        ? "stopped"
        : ringOf(status.state);
  const title = origin?.label ?? origin?.file.split("/").at(-1) ?? run;

  if (layout === "card") {
    return (
      <article data-slot="run-card" className="flex min-w-0 flex-col gap-2 rounded-lg border p-3">
        <div className="flex min-w-0 items-center gap-2">
          <StateRing state={ringState} label={status.state} />
          <NavLink to={runTarget(run)} className="min-w-0 truncate text-sm font-semibold hover:underline">
            {title}
          </NavLink>
          <IdChip id={run} short />
        </div>
        {status.waiting && <p className="text-xs text-muted-foreground">{status.waiting}</p>}
        {status.reason && <p className="text-xs text-muted-foreground">{status.reason}</p>}
        <Button size="xs" variant="outline" className="self-start" onClick={() => nav.navigate(runTarget(run))}>
          Открыть запуск
        </Button>
      </article>
    );
  }

  const inPane = layout === "pane";
  const phases = planOf(data, toStep);
  const current = phases.find((phase) => phase.state === "running" || phase.state === "waiting")?.id;
  const reread = () => {
    void inspection.refetch();
  };

  const recompute = (planTarget: PlanTarget): void => {
    void resume.call(recomputeOf(data, planTarget)).finally(reread);
  };
  const halt = (planTarget: PlanTarget): void => {
    void stop.call(stopOf(data, planTarget)).finally(reread);
  };
  const failure = resume.error ?? stop.error;

  return (
    <article data-slot="run-page" className="flex min-w-0 flex-col gap-4 p-4">
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <StateRing state={ringState} label={status.state} />
          <h2 className="min-w-0 text-lg font-semibold">{title}</h2>
          <IsolationMark subject="Сценарий" boxed={origin?.boxed} />
          <IdChip id={run} />
          <Button size="xs" variant="ghost" onClick={() => setDiscussOpen((v) => !v)}>
            Обсудить
          </Button>
          {data.usage !== undefined && (
            <span
              data-slot="run-usage"
              className="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums"
              title={[formatUsageDetail(data.usage), data.usageCoverage &&
                "Ходов с расходом " + data.usageCoverage.reported + "/" + data.usageCoverage.ended +
                ", с ценой " + data.usageCoverage.priced + "/" + data.usageCoverage.ended].filter(Boolean).join(" · ")}
            >
              {formatUsageCompact(data.usage)}
              {data.usageCoverage && (data.usageCoverage.reported < data.usageCoverage.ended ||
                data.usageCoverage.incomplete > 0 ||
                (data.usageCoverage.priced > 0 && data.usageCoverage.priced < data.usageCoverage.ended)) && " · частично"}
            </span>
          )}
        </div>
        <p className="min-w-0 truncate text-xs text-muted-foreground" data-slot="run-directory">
          {origin?.directory ? <FileRef path={origin.directory} /> : "Без рабочего каталога"}
        </p>
        {status.resumedFrom && (
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-slot="run-resumed-from">
            <span>Продолжен из</span>
            <NavLink to={runTarget(status.resumedFrom)} className="font-mono underline-offset-2 hover:underline">
              {status.resumedFrom}
            </NavLink>
          </p>
        )}
        {supersededBy && (
          <p className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground" data-slot="run-superseded">
            <span className="nw-tag">Заменён ревизией</span>
            <NavLink to={runTarget(supersededBy)} className="font-mono underline-offset-2 hover:underline">
              {supersededBy}
            </NavLink>
          </p>
        )}
      </header>
      {discussOpen && (
        <DiscussDraft
          open={discussOpen}
          draft={{
            target: target.entity("run", run),
            refs: [{ kind: "run", id: run }],
            text: `Посмотри запуск ${run}: ${title}`,
          }}
          onSend={async (draft) => {
            await client.ui.discuss(draft);
            setDiscussOpen(false);
          }}
          onClose={() => setDiscussOpen(false)}
        />
      )}
      <RunCommands
        run={run}
        state={status.state}
        workflow={origin?.workflow}
        inspection={data}
        onRefresh={reread}
      />
      {viewer.isOwner && origin && (origin.sourceSeq !== undefined || origin.workflow !== undefined) && (
        <SourceCodeDetails
          url={sourceUrlOf({
            ...(origin.sourceSeq === undefined ? {} : { seq: origin.sourceSeq }),
            ...(origin.workflow === undefined ? {} : { workflow: origin.workflow }),
            ...(origin.version === undefined ? {} : { version: origin.version }),
          })}
          file={origin.file}
        />
      )}
      <InspectedTrack
        key={run}
        inspection={data}
        detail={!inPane}
        chronological={inPane}
        defaultOrientation={inPane ? "vertical" : "horizontal"}
      />
      {(data.historicalOmitted ?? 0) > 0 || showHistorical ? (
        <button type="button" className="desk-disclose self-start" onClick={() => setShowHistorical((prev) => !prev)}>
          {showHistorical ? "Скрыть предыдущие попытки" : `Показать предыдущие попытки (${data.historicalOmitted})`}
        </button>
      ) : null}
      {status.outcome?.status === "done" &&
        (status.outcome.result !== undefined ||
          (status.outcome.truncated === true && status.outcome.resultPreview !== undefined)) && (
          <details open>
            <summary>
              Результат
              {status.outcome.result === undefined &&
              status.outcome.truncated === true &&
              status.outcome.totalBytes !== undefined
                ? ` (фрагмент из ${status.outcome.totalBytes} Б)`
                : status.outcome.result === undefined && status.outcome.truncated === true
                  ? " (фрагмент)"
                  : ""}
            </summary>
            {status.outcome.result !== undefined ? (
              <DataValue value={status.outcome.result} />
            ) : (
              <pre data-slot="run-result-preview" className="overflow-x-auto whitespace-pre-wrap wrap-anywhere text-xs">
                {status.outcome.resultPreview}
              </pre>
            )}
          </details>
        )}
      <RunDiagnosis diagnosis={data.diagnosis} />
      <details className="nw-plan-controls">
        <summary>Управление фазами и шагами</summary>
        <PhasePlan
          phases={phases}
          onRecompute={viewer.can(workflowResume) ? recompute : undefined}
          onStop={viewer.can(workflowStop) ? halt : undefined}
          canRecompute={() =>
            status.state !== "running" &&
            (status.revisable ?? (status.outcome?.status !== "cancelled" && status.outcome?.status !== "superseded"))
          }
          canStop={(planTarget: PlanTarget) =>
            status.state !== "finished" && (planTarget.step !== undefined || planTarget.phase === current)
          }
          explainRecompute={(planTarget: PlanTarget) =>
            recomputeOf(data, planTarget).from === undefined
              ? "Restart the run from the top. The workflow reuses recorded results where it can. Calls that run again may repeat a message or another external change."
              : undefined
          }
          explainStop={(planTarget: PlanTarget) =>
            planTarget.step === undefined
              ? "Ends the whole run and interrupts the sessions it started."
              : "Stops this step: it ends as cancelled, its sessions are interrupted, and the rest of the run goes on."
          }
        />
      </details>
      <RunSessions sessions={data.sessions ?? []} />
      {failure === null ? null : (
        <p role="alert" className="text-sm text-destructive">
          {failure.message}
        </p>
      )}
    </article>
  );
}

function WorkflowRunScreenView({ params, layout }: ScreenComponentProps<WorkflowRunScreenParams>) {
  return <RunDetailView run={params.id} layout={layout} tab={params.tab} />;
}

export const WorkflowRunScreen = defineScreen<WorkflowRunScreenParams>({
  id: "workflow.run",
  title: "Запуск",
  layouts: ["full", "pane", "card"],
  component: WorkflowRunScreenView,
});
