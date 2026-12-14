import { target, useAction, useLive, useNavigation, useNiwa } from "@niwa-labs/ui";
import { DataValue } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import {
  workflowCancel,
  workflowInspect,
  type ReviseInput,
  type ReviseOutput,
  type RunEntry,
  type WorkflowInspection,
} from "../actions.ts";
import {
  catalogue,
  runCodeTarget,
  runTarget,
  WORKFLOW_LIVE_TOPIC,
  workflowLaunchTarget,
  workflowTarget,
} from "./catalogue-actions.ts";
import { NavLink } from "./nav-link.tsx";
import { useViewerSummary } from "./viewer.ts";

type Props = {
  readonly run: string;
  readonly state: RunEntry["state"];
  readonly workflow?: string | undefined;
  readonly compact?: boolean;
  readonly inspection?: WorkflowInspection;
  readonly onRefresh?: () => void;
};

export function RunCommands(props: Props) {
  const [expanded, setExpanded] = useState(false);
  if (props.compact && !expanded) {
    return (
      <button type="button" className="desk-disclose" onClick={() => setExpanded(true)}>
        Управление запуском
      </button>
    );
  }
  return <Commands {...props} />;
}

function Commands({ run, state, workflow, inspection: initialInspection, onRefresh }: Props) {
  const client = useNiwa();
  const viewer = useViewerSummary();
  const nav = useNavigation();
  const [useLatest, setUseLatest] = useState(false);
  const [loadedInspection, setLoadedInspection] = useState<WorkflowInspection | undefined>(initialInspection);
  const [inspectError, setInspectError] = useState<Error | null>(null);

  const loadInspection = useCallback(async () => {
    if (initialInspection !== undefined || !viewer.can(workflowInspect)) return;
    setInspectError(null);
    try {
      const res = await client.call<WorkflowInspection>(workflowInspect.name, { run });
      setLoadedInspection(res);
    } catch (err) {
      setInspectError(err instanceof Error ? err : new Error(String(err)));
    }
  }, [client, initialInspection, run, viewer]);

  useEffect(() => {
    if (initialInspection !== undefined) {
      setLoadedInspection(initialInspection);
      return;
    }
    void loadInspection();
  }, [initialInspection, loadInspection]);

  useLive(WORKFLOW_LIVE_TOPIC, {
    enabled: initialInspection === undefined,
    onEvent: () => void loadInspection(),
  });

  const inspection = initialInspection ?? loadedInspection;
  const status = inspection?.status;
  const manual = status?.manualPause;

  const pause = useAction<{ run: string }, unknown>(catalogue.pause.name);
  const resume = useAction<{ run: string; choice?: "retry" | "skip" | "cancel" | "recheck"; from?: string }, unknown>(
    catalogue.resume.name,
  );
  const onward = useAction<{ run: string; pause: string }, unknown>(catalogue.continue.name);
  const cancel = useAction<{ run: string }, unknown>(workflowCancel.name);
  const revise = useAction<z.input<typeof ReviseInput>, z.output<typeof ReviseOutput>>(catalogue.revise.name);

  const pending = pause.pending || resume.pending || onward.pending || cancel.pending || revise.pending;
  const error = pause.error ?? resume.error ?? onward.error ?? cancel.error ?? revise.error ?? inspectError;
  const refresh = () => {
    onRefresh?.();
    if (initialInspection === undefined) void loadInspection();
  };

  const finished = (status?.state ?? state) === "finished";
  const stopped = status?.state === "paused";
  const waiting = Boolean(status?.waiting) || Boolean((status as { waitingFor?: unknown } | undefined)?.waitingFor);
  const canRevise =
    (status?.revisable ?? (stopped || waiting || status?.outcome?.status === "failed")) &&
    viewer.can(catalogue.revise);
  const originId = inspection?.origin?.workflow ?? workflow;

  return (
    <div className="desk-controls">
      <div className="desk-tools">
        {originId && <NavLink to={workflowTarget(originId)}>Сценарий</NavLink>}
        {viewer.isOwner && (inspection?.origin?.sourceSeq !== undefined || originId !== undefined) && (
          <NavLink to={runCodeTarget(run)}>Код</NavLink>
        )}
        {finished && viewer.can(catalogue.start) && (
          <NavLink to={workflowLaunchTarget({ run, ...(originId ? { id: originId } : {}) })}>
            ↻ Запустить снова
          </NavLink>
        )}
        {!finished && status && !manual && !stopped && viewer.can(catalogue.pause) && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              void pause.call({ run }).finally(refresh);
            }}
          >
            Пауза
          </button>
        )}
        {manual && viewer.can(catalogue.continue) && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              void onward.call({ run, pause: manual.id }).finally(refresh);
            }}
          >
            {manual.state === "requested" ? "Снять запрос паузы" : "Продолжить"}
          </button>
        )}
        {stopped &&
          !manual &&
          viewer.can(catalogue.resume) &&
          (["retry", "skip"] as const)
            .filter((c) => status.choices?.includes(c))
            .map((choice) => (
              <button
                type="button"
                key={choice}
                disabled={pending}
                onClick={() => {
                  void resume.call({ run, choice }).finally(refresh);
                }}
              >
                {choice === "retry" ? "Повторить шаг" : "Пропустить шаг"}
              </button>
            ))}
        {!finished && viewer.can(workflowCancel) && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              if (window.confirm("Остановить запуск " + run + "?")) {
                void cancel.call({ run }).finally(refresh);
              }
            }}
          >
            Остановить запуск
          </button>
        )}
      </div>
      {canRevise && (
        <details>
          <summary>Пересмотреть сценарий</summary>
          <form
            className="desk-form"
            onSubmit={(e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              const file = String(form.get("file") ?? "").trim();
              const from = String(form.get("from") ?? "").trim();
              const payload: z.input<typeof ReviseInput> =
                useLatest && originId
                  ? { run, id: originId, latest: true, ...(from ? { from } : {}) }
                  : { run, ...(file ? { file } : {}), ...(from ? { from } : {}) };
              void revise
                .call(payload)
                .then((data) => {
                  refresh();
                  if (data.run && data.run !== run) {
                    nav.navigate(target.entity("run", data.run));
                  }
                })
                .catch(() => {
                  refresh();
                });
            }}
          >
            {originId && (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  name="latest"
                  checked={useLatest}
                  onChange={(e) => setUseLatest(e.target.checked)}
                />
                <span>Переключить на свежую зарегистрированную версию (latest)</span>
              </label>
            )}
            {!useLatest && (
              <label>
                Исправленный файл
                <input name="file" defaultValue={inspection?.origin?.file} />
              </label>
            )}
            <label>
              Пересчитать с шага / фазы (необязательно)
              <input name="from" placeholder="ключ шага или название фазы" />
            </label>
            <button type="submit" disabled={pending}>
              Применить ревизию
            </button>
          </form>
        </details>
      )}
      {revise.data && (
        <div className="flex flex-col gap-2">
          {revise.data.run && revise.data.run !== run && (
            <p className="text-sm">
              Создана ревизия: <NavLink to={runTarget(revise.data.run)}>{revise.data.run}</NavLink>
            </p>
          )}
          <DataValue value={revise.data.revision} />
        </div>
      )}
      {error && <p role="alert">{error.message}</p>}
    </div>
  );
}
