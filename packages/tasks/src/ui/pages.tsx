/**
 * Trusted UI screens for `@niwa-labs/tasks`:
 * - `tasks.list`: open & completed tasks with cursor pagination and quick creation
 * - `tasks.task`: canonical task entity view (`owns: "task"`) with progress report & finish/fail controls
 */

import type { Address } from "@niwa-labs/core";
import {
  DiscussDraft,
  defineScreen,
  target,
  useAction,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import { Button, CopyValue, DataValue, PageSection, SchemaView, StateRing } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { z } from "zod";

import type { TaskEntity, taskList } from "../actions.ts";

type TaskListOutput = z.output<typeof taskList.output>;
type TaskItem = TaskListOutput["items"][number];

function runIdOfAddress(address: Address): string | undefined {
  if (!("id" in address) || address.id === undefined) return undefined;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function TaskAddress({ address }: { address: Address }) {
  const { navigate } = useNavigation();
  if (address.kind === "owner") return <>Владелец</>;
  const runId = runIdOfAddress(address);
  if (runId !== undefined) {
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("run", runId))}>
        {runId}
      </button>
    );
  }
  if (address.kind === "task") {
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("task", address.id))}>
        {address.id}
      </button>
    );
  }
  if (address.kind === "session") {
    const label = [address.harness, address.id].filter(Boolean).join(" · ");
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("session", address.id))}>
        {label}
      </button>
    );
  }
  return <>{address.id}</>;
}

function TaskRow({ task }: { task: TaskItem }) {
  const { navigate } = useNavigation();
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
        <button
          type="button"
          className="text-left text-base font-semibold wrap-anywhere hover:underline"
          onClick={() => navigate(target.entity("task", task.id))}
        >
          {task.description}
        </button>
        {linkedRun !== undefined && (
          <div className="flex min-w-0 items-center" data-slot="task-workflow-run">
            <button
              type="button"
              className="text-sm text-muted-foreground underline hover:opacity-80"
              onClick={() => navigate(target.entity("run", linkedRun))}
            >
              {linkedRun}
            </button>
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

function CreateTaskInline({ onCreated }: { onCreated: (id: string) => void }) {
  const create = useAction<Record<string, unknown>, { id: string }>("task.create");
  const [openForm, setOpenForm] = useState(false);
  const [kind, setKind] = useState("work");
  const [description, setDescription] = useState("");
  const [text, setText] = useState("");
  const [responsibleKind, setResponsibleKind] = useState<"owner" | "agent">("owner");
  const [responsibleId, setResponsibleId] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  if (!openForm) {
    return (
      <div className="flex justify-end">
        <Button size="sm" onClick={() => setOpenForm(true)}>
          Создать задачу
        </Button>
      </div>
    );
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setValidationError(null);
    const trimmedDesc = description.trim();
    const trimmedText = (text.trim() || trimmedDesc).trim();
    if (trimmedDesc.length < 3) {
      setValidationError("Укажите краткое описание (от 3 символов).");
      return;
    }
    const responsible: Address =
      responsibleKind === "owner"
        ? { kind: "owner" }
        : { kind: "agent", id: responsibleId.trim() || "rin" };
    try {
      const result = await create.call({
        kind: kind.trim() || "work",
        description: trimmedDesc,
        text: trimmedText,
        askedBy: { kind: "owner" },
        responsible,
        reportTo: { kind: "owner" },
      });
      setDescription("");
      setText("");
      setOpenForm(false);
      onCreated(result.id);
    } catch {
      // Handled via create.error
    }
  };

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3 rounded-lg border p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Кратко</span>
          <input
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Например: Проверить отчёт"
            className="rounded border px-2 py-1 text-sm"
          />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          <span className="font-medium">Тип</span>
          <input
            type="text"
            value={kind}
            onChange={(e) => setKind(e.target.value)}
            className="rounded border px-2 py-1 text-sm"
          />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Описание</span>
        <textarea
          rows={3}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="Подробные инструкции для задачи"
          className="rounded border px-2 py-1 text-sm"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select
          value={responsibleKind}
          onChange={(e) => setResponsibleKind(e.target.value === "agent" ? "agent" : "owner")}
          className="rounded border px-2 py-1"
        >
          <option value="owner">Владелец</option>
          <option value="agent">Агент</option>
        </select>
        {responsibleKind === "agent" && (
          <input
            type="text"
            value={responsibleId}
            onChange={(e) => setResponsibleId(e.target.value)}
            placeholder="Имя агента (например rin)"
            className="rounded border px-2 py-1 text-sm"
          />
        )}
      </div>
      {(validationError || create.error) && (
        <p role="alert" className="text-sm text-destructive">
          {validationError ?? create.error?.message}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={create.pending}>
          {create.pending ? "Создаю…" : "Создать"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setOpenForm(false)}>
          Отмена
        </Button>
      </div>
    </form>
  );
}

export const TasksListScreen = defineScreen({
  id: "tasks.list",
  title: "Задачи",
  layouts: ["full", "pane"],
  component: function TasksListComponent({}: ScreenComponentProps) {
    const client = useNiwa();
    const { navigate } = useNavigation();
    const [openStack, setOpenStack] = useState<string[]>([]);
    const [doneStack, setDoneStack] = useState<string[]>([]);
    const [openData, setOpenData] = useState<TaskListOutput | null>(null);
    const [doneData, setDoneData] = useState<TaskListOutput | null>(null);
    const [loading, setLoading] = useState(true);
    const [openError, setOpenError] = useState<Error | null>(null);
    const [doneError, setDoneError] = useState<Error | null>(null);

    const openCursor = openStack.at(-1);
    const doneCursor = doneStack.at(-1);

    const reload = useCallback(async () => {
      const [openRes, doneRes] = await Promise.allSettled([
        client.call<TaskListOutput>("task.list", openCursor === undefined ? {} : { cursor: openCursor }),
        client.call<TaskListOutput>(
          "task.list",
          doneCursor === undefined ? { status: "done" } : { status: "done", cursor: doneCursor },
        ),
      ]);
      if (openRes.status === "fulfilled") {
        setOpenData(openRes.value);
        setOpenError(null);
      } else {
        setOpenError(openRes.reason instanceof Error ? openRes.reason : new Error(String(openRes.reason)));
      }
      if (doneRes.status === "fulfilled") {
        setDoneData(doneRes.value);
        setDoneError(null);
      } else {
        setDoneError(doneRes.reason instanceof Error ? doneRes.reason : new Error(String(doneRes.reason)));
      }
      setLoading(false);
    }, [client, openCursor, doneCursor]);

    useEffect(() => {
      void reload();
    }, [reload]);

    useLive("surface.live:slice:tasks.assigned", {
      onEvent: () => {
        void reload();
      },
    });

    if (loading && openData === null && doneData === null) return <p role="status">Загружаю задачи…</p>;
    if (openError !== null && doneError !== null && openData === null && doneData === null) {
      return <p role="alert">Не удалось загрузить задачи.</p>;
    }
    const openItems = openData?.items ?? [];
    const doneItems = doneData?.items ?? [];

    return (
      <div className="flex flex-col gap-4">
        <CreateTaskInline
          onCreated={(id) => {
            void reload();
            navigate(target.entity("task", id));
          }}
        />
        <PageSection title="В работе">
          {openError !== null ? (
            <p role="alert">Не удалось загрузить открытые задачи.</p>
          ) : openItems.length === 0 ? (
            <p>Открытых задач нет.</p>
          ) : (
            <>
              <ul data-slot="tasks" className="divide-y">
                {openItems.map((task) => (
                  <TaskRow key={task.id} task={task} />
                ))}
              </ul>
              {(openStack.length > 0 || openData?.nextCursor !== undefined) && (
                <div className="flex items-center gap-2 pt-2">
                  {openStack.length > 0 && (
                    <Button variant="outline" size="sm" onClick={() => setOpenStack((s) => s.slice(0, -1))}>
                      Назад
                    </Button>
                  )}
                  {openData?.nextCursor !== undefined && (
                    <Button variant="outline" size="sm" onClick={() => setOpenStack((s) => [...s, openData.nextCursor!])}>
                      Дальше
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </PageSection>
        {doneItems.length > 0 && (
          <PageSection title="Завершённые">
            <ul data-slot="completed-tasks" className="divide-y">
              {doneItems.map((task) => (
                <TaskRow key={task.id} task={task} />
              ))}
            </ul>
            {(doneStack.length > 0 || doneData?.nextCursor !== undefined) && (
              <div className="flex items-center gap-2 pt-2">
                {doneStack.length > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setDoneStack((s) => s.slice(0, -1))}>
                    Назад
                  </Button>
                )}
                {doneData?.nextCursor !== undefined && (
                  <Button variant="outline" size="sm" onClick={() => setDoneStack((s) => [...s, doneData.nextCursor!])}>
                    Дальше
                  </Button>
                )}
              </div>
            )}
          </PageSection>
        )}
      </div>
    );
  },
});

export const TaskDetailScreen = defineScreen({
  id: "tasks.task",
  title: "Задача",
  layouts: ["full", "pane", "card"],
  component: function TaskDetailComponent({ params }: ScreenComponentProps) {
    const client = useNiwa();
    const taskId = typeof params.id === "string" ? params.id : "";
    const [data, setData] = useState<TaskEntity | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<Error | null>(null);

    const reportAction = useAction("task.report");
    const finishAction = useAction("task.finish");
    const failAction = useAction("task.fail");
    const [mode, setMode] = useState<"none" | "report" | "finish" | "fail">("none");
    const [inputText, setInputText] = useState("");
    const [actionError, setActionError] = useState<string | null>(null);

    const reload = useCallback(async () => {
      if (!taskId) return;
      try {
        const res = await client.call<TaskEntity>("task.get", { id: taskId, detail: "full" });
        setData(res);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        setLoading(false);
      }
    }, [client, taskId]);

    useEffect(() => {
      setLoading(true);
      void reload();
    }, [reload]);

    useLive(`surface.live:entity:task:${taskId}`, {
      enabled: taskId.length > 0,
      onEvent: () => {
        void reload();
      },
    });

    if (loading && data === null) return <p role="status">Загружаю задачу…</p>;
    if (error !== null || data === null) return <p role="alert">Не удалось загрузить задачу.</p>;

    const taskText = data.text ?? data.description;
    const reportTo = data.reportTo ?? data.askedBy;
    const state = data.status === "open" ? "running" : data.outcome?.status === "failure" ? "failed" : "done";
    const status = state === "running" ? "В работе" : state === "failed" ? "Не выполнена" : "Завершена";

    const submitInlineAction = async (event: FormEvent) => {
      event.preventDefault();
      setActionError(null);
      const trimmed = inputText.trim();
      if (!trimmed) {
        setActionError("Поле не может быть пустым.");
        return;
      }
      try {
        if (mode === "report") {
          await reportAction.call({ task: data.id, text: trimmed });
        } else if (mode === "finish") {
          let result: unknown = trimmed;
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
              result = JSON.parse(trimmed);
            } catch {
              result = trimmed;
            }
          }
          await finishAction.call({ task: data.id, result });
        } else if (mode === "fail") {
          await failAction.call({ task: data.id, reason: trimmed });
        }
        setInputText("");
        setMode("none");
        await reload();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    };

    const busy = reportAction.pending || finishAction.pending || failAction.pending;

    return (
      <article data-slot="task-page" className="desk-page flex flex-col gap-4">
        <header className="min-w-0 flex flex-col gap-3">
          <p className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <StateRing state={state} label={status} />
            <span>
              {status} · {data.kind}
            </span>
            <CopyValue value={data.id} name="Скопировать номер задачи" />
          </p>
          <h2 className="text-2xl font-semibold wrap-anywhere">{data.description}</h2>
          {data.status === "open" && (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setMode(mode === "report" ? "none" : "report")}>
                Добавить отчёт
              </Button>
              <Button size="sm" onClick={() => setMode(mode === "finish" ? "none" : "finish")}>
                Завершить задачу
              </Button>
              <Button variant="outline" size="sm" onClick={() => setMode(mode === "fail" ? "none" : "fail")}>
                Отметить как не выполненную
              </Button>
            </div>
          )}
          {mode !== "none" && data.status === "open" && (
            <form onSubmit={(e) => void submitInlineAction(e)} className="flex flex-col gap-2 rounded-lg border p-3">
              <textarea
                rows={3}
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                placeholder={
                  mode === "report"
                    ? "Текст отчёта о ходе работы…"
                    : mode === "finish"
                      ? "Результат (текст или JSON)…"
                      : "Причина неудачи…"
                }
                className="rounded border px-2 py-1 text-sm"
              />
              {actionError && (
                <p role="alert" className="text-sm text-destructive">
                  {actionError}
                </p>
              )}
              <div className="flex items-center gap-2">
                <Button type="submit" size="sm" disabled={busy}>
                  {busy ? "Сохраняю…" : "Отправить"}
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setMode("none")}>
                  Отмена
                </Button>
              </div>
            </form>
          )}
        </header>
        {taskText !== data.description && <p className="whitespace-pre-wrap wrap-anywhere">{taskText}</p>}
        <PageSection title="Участники">
          <dl className="nw-fields">
            <div>
              <dt>Поставил задачу</dt>
              <dd>
                <TaskAddress address={data.askedBy} />
              </dd>
            </div>
            <div>
              <dt>Ответственный</dt>
              <dd>
                <TaskAddress address={data.responsible} />
              </dd>
            </div>
            <div>
              <dt>Получатель отчёта</dt>
              <dd>
                <TaskAddress address={reportTo} />
              </dd>
            </div>
          </dl>
        </PageSection>
        {data.outcome?.status === "failure" ? (
          <PageSection title="Почему задача не выполнена">
            <DataValue value={data.outcome.reason} />
          </PageSection>
        ) : data.outcome?.status === "result" ? (
          <PageSection title="Результат" data-slot="task-result">
            <DataValue value={data.outcome.result} />
          </PageSection>
        ) : (
          data.result && (
            <PageSection title="Ожидаемый результат">
              <SchemaView schema={data.result} />
            </PageSection>
          )
        )}
        <PageSection title="Обсудить с агентом">
          <DiscussDraft
            draft={{
              target: target.entity("task", data.id),
              refs: [{ kind: "task", id: data.id }],
              text: `Обсудить задачу ${data.id}: ${data.description}`,
            }}
          />
        </PageSection>
      </article>
    );
  },
});
