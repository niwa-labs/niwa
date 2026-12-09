import { DataValue } from "@niwa-labs/ui-kit";
import { PageLink, useAction, useCall, useNavigate, useViewer } from "@niwa-labs/cockpit-sdk";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { workflowCancel, workflowInspect, type RunEntry, type WorkflowInspection } from "../actions.ts";
import { catalogue, catalogueEvents, workflowPath } from "./catalogue-actions.ts";
import { runCodePath } from "./source-view.tsx";

type Props = { run: string; state: RunEntry["state"]; workflow?: string | undefined; compact?: boolean };
export function RunCommands(props: Props) {
  const [expanded, setExpanded] = useState(false);
  if (props.compact && !expanded)
    return (
      <button className="desk-disclose" onClick={() => setExpanded(true)}>
        Управление запуском
      </button>
    );
  return <Commands {...props} />;
}
function Commands({ run, state, workflow }: Props) {
  const viewer = useViewer();
  const navigate = useNavigate();
  const client = useQueryClient();
  const [useLatest, setUseLatest] = useState(false);
  const inspect = useCall(workflowInspect, { run }, { enabled: viewer.can(workflowInspect), refreshOn: catalogueEvents });
  const inspection = inspect.data as unknown as WorkflowInspection | undefined;
  const status = inspection?.status;
  const manual = status?.manualPause;
  const pause = useAction(catalogue.pause);
  const resume = useAction(catalogue.resume);
  const onward = useAction(catalogue.continue);
  const cancel = useAction(workflowCancel);
  const revise = useAction(catalogue.revise);
  const pending = pause.isPending || resume.isPending || onward.isPending || cancel.isPending || revise.isPending;
  const error = pause.error ?? resume.error ?? onward.error ?? cancel.error ?? revise.error ?? inspect.error;
  const refresh = () => void client.invalidateQueries({ queryKey: ["niwa", "call"] });
  const finished = (status?.state ?? state) === "finished";
  const stopped = status?.state === "paused";
  const waiting = Boolean(status?.waiting) || Boolean((status as { waitingFor?: unknown } | undefined)?.waitingFor);
  const canRevise =
    (status?.revisable ?? (stopped || waiting || status?.outcome?.status === "failed")) &&
    viewer.can(catalogue.revise);
  const originId = inspection?.origin?.workflow ?? workflow;
  const launch = new URLSearchParams({ run, ...(originId ? { id: originId } : {}) });
  return (
    <div className="desk-controls">
      <div className="desk-tools">
        {originId && <PageLink to={workflowPath(originId)}>Сценарий</PageLink>}
        {viewer.owner && (inspection?.origin?.sourceSeq !== undefined || originId !== undefined) && (
          <PageLink to={runCodePath(run)}>Код</PageLink>
        )}
        {finished && viewer.can(catalogue.start) && (
          <PageLink to={"/workflows/launch?" + launch}>↻ Запустить снова</PageLink>
        )}
        {!finished && status && !manual && !stopped && viewer.can(catalogue.pause) && (
          <button disabled={pending} onClick={() => pause.mutate({ run }, { onSettled: refresh })}>
            Пауза
          </button>
        )}
        {manual && viewer.can(catalogue.continue) && (
          <button disabled={pending} onClick={() => onward.mutate({ run, pause: manual.id }, { onSettled: refresh })}>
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
                key={choice}
                disabled={pending}
                onClick={() => resume.mutate({ run, choice }, { onSettled: refresh })}
              >
                {choice === "retry" ? "Повторить шаг" : "Пропустить шаг"}
              </button>
            ))}
        {!finished && viewer.can(workflowCancel) && (
          <button
            disabled={pending}
            onClick={() => {
              if (window.confirm("Остановить запуск " + run + "?")) cancel.mutate({ run }, { onSettled: refresh });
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
              const payload =
                useLatest && originId
                  ? { run, id: originId, latest: true, ...(from ? { from } : {}) }
                  : { run, ...(file ? { file } : {}), ...(from ? { from } : {}) };
              revise.mutate(payload, {
                onSuccess: (data) => {
                  refresh();
                  if (data.run && data.run !== run) {
                    navigate(`/runs/${encodeURIComponent(data.run)}`);
                  }
                },
                onSettled: refresh,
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
            <button disabled={pending}>Применить ревизию</button>
          </form>
        </details>
      )}
      {revise.data && (
        <div className="flex flex-col gap-2">
          {revise.data.run && revise.data.run !== run && (
            <p className="text-sm">
              Создана ревизия:{" "}
              <PageLink to={`/runs/${encodeURIComponent(revise.data.run)}`}>{revise.data.run}</PageLink>
            </p>
          )}
          <DataValue value={revise.data.revision} />
        </div>
      )}
      {error && <p role="alert">{error.message}</p>}
    </div>
  );
}
