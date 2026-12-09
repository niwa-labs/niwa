/** The host's tasks, grouped by state, with the contract and outcome of each task. */

import { EntityLink, PageCommands, PageLink, useCall, type PageProps } from "@niwa-labs/cockpit-sdk";
import type { Address } from "@niwa-labs/core";
import { CopyValue, DataValue, PageSection, SchemaView, StateRing } from "@niwa-labs/ui-kit";
import type { z } from "zod";

import { taskGet, taskList, type TaskEntity } from "../actions.ts";

type TaskItem = z.output<typeof taskList.output>["items"][number];

const refreshOn = { types: ["task.*"] };

function runIdOfAddress(address: Address): string | undefined {
  if (!("id" in address) || address.id === undefined) return undefined;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function TaskAddress({ address }: { address: Address }) {
  if (address.kind === "owner") return <>Владелец</>;
  const runId = runIdOfAddress(address);
  if (runId !== undefined) return <EntityLink entity={{ kind: "run", id: runId }} short />;
  if (address.kind === "task") return <EntityLink entity={{ kind: "task", id: address.id }} short />;
  if (address.kind === "session") {
    const label = [address.harness, address.id].filter(Boolean).join(" · ");
    return <EntityLink entity={address.id} label={label} />;
  }
  return <>{address.id}</>;
}

function TaskRow({ task }: { task: TaskItem }) {
  const done = task.status === "done";
  const responsibleRun = runIdOfAddress(task.responsible);
  const askedByRun = task.askedBy ? runIdOfAddress(task.askedBy) : undefined;
  const linkedRun = responsibleRun ?? askedByRun;
  return (
    <li data-slot="task-row" data-status={task.status} className="flex min-w-0 items-start gap-3 py-2">
      <span className="mt-1 shrink-0">
        <StateRing state={done ? "done" : "running"} label={done ? "Завершена" : "В работе"} />
      </span>
      <div className="min-w-0 flex flex-col gap-1">
        <PageLink to={"/tasks/" + encodeURIComponent(task.id)} className="text-base font-semibold wrap-anywhere hover:underline">
          {task.description}
        </PageLink>
        {linkedRun !== undefined && (
          <div className="flex min-w-0 items-center" data-slot="task-workflow-run">
            <EntityLink entity={{ kind: "run", id: linkedRun }} short />
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground wrap-anywhere">
          <span>{task.kind}</span>
          {responsibleRun === undefined && (
            <span className="inline-flex flex-wrap items-center gap-1">
              <span>Ответственный ·</span>
              <TaskAddress address={task.responsible} />
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

export function TasksPage() {
  const tasks = useCall(taskList, {}, { refreshOn });
  if (tasks.isPending) return <p role="status">Загружаю задачи…</p>;
  if (tasks.isError) return <p role="alert">Не удалось загрузить задачи.</p>;
  const open = tasks.data.items.filter((task) => task.status === "open").toReversed();
  const done = tasks.data.items.filter((task) => task.status === "done").toReversed();
  return (
    <>
      <PageSection title="В работе">
        {open.length === 0 ? <p>Открытых задач нет.</p> : (
          <ul data-slot="tasks" className="divide-y">{open.map((task) => <TaskRow key={task.id} task={task} />)}</ul>
        )}
      </PageSection>
      {done.length > 0 && (
        <PageSection title="Завершённые">
          <ul data-slot="completed-tasks" className="divide-y">{done.map((task) => <TaskRow key={task.id} task={task} />)}</ul>
        </PageSection>
      )}
    </>
  );
}

export function TaskPage({ params }: PageProps<"/tasks/$taskId">) {
  const task = useCall(taskGet, { id: params.taskId }, { refreshOn });
  if (task.isPending) return <p role="status">Загружаю задачу…</p>;
  if (task.isError) return <p role="alert">Не удалось загрузить задачу.</p>;
  const data = task.data as unknown as TaskEntity;
  const state = data.status === "open" ? "running" : data.outcome?.status === "failure" ? "failed" : "done";
  const status = state === "running" ? "В работе" : state === "failed" ? "Не выполнена" : "Завершена";
  return (
    <article data-slot="task-page" className="desk-page">
      <header className="min-w-0 flex flex-col gap-3">
        <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <StateRing state={state} label={status} />
          <span>{status} · {data.kind}</span>
          <CopyValue value={data.id} name="Скопировать номер задачи" />
        </p>
        <h2 className="text-2xl font-semibold wrap-anywhere">{data.description}</h2>
        {data.status === "open" && (
          <PageCommands commands={[
            { action: "task.report", label: "Добавить отчёт", preset: { task: data.id } },
            { action: "task.finish", label: "Завершить задачу", preset: { task: data.id } },
          ]} />
        )}
      </header>
      {data.text !== data.description && <p className="whitespace-pre-wrap wrap-anywhere">{data.text}</p>}
      <PageSection title="Участники">
        <dl className="nw-fields">
          <div><dt>Поставил задачу</dt><dd><TaskAddress address={data.askedBy} /></dd></div>
          <div><dt>Ответственный</dt><dd><TaskAddress address={data.responsible} /></dd></div>
          <div><dt>Получатель отчёта</dt><dd><TaskAddress address={data.reportTo} /></dd></div>
        </dl>
      </PageSection>
      {data.outcome?.status === "failure" ? (
        <PageSection title="Почему задача не выполнена"><DataValue value={data.outcome.reason} /></PageSection>
      ) : data.outcome?.status === "result" ? (
        <PageSection title="Результат" data-slot="task-result"><DataValue value={data.outcome.result} /></PageSection>
      ) : data.result && (
        <PageSection title="Ожидаемый результат"><SchemaView schema={data.result} /></PageSection>
      )}
    </article>
  );
}
