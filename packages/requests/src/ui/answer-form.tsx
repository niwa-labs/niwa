import { useAction, useNiwa, type ViewerSummary } from "@niwa-labs/ui";
import type { JsonValue } from "@niwa-labs/core";
import { Button, cn } from "@niwa-labs/ui-kit";
import { useEffect, useState } from "react";

import {
  REQUEST_ANSWER,
  REQUEST_CANCEL,
  REQUEST_RESOLVE,
  type CompactQuestion,
  type CompactQuestionOption,
  type OpenRequest,
} from "../actions.ts";
import { answerOf, EMPTY, type Built, type Filled } from "./answers.ts";
import { readFields, SchemaFields, type FormSchema } from "./schema-fields.tsx";

function OptionButton({
  option,
  selected,
  onPick,
}: {
  option: CompactQuestionOption;
  selected: boolean;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onPick}
      className={cn(
        "flex min-w-0 flex-col items-start rounded-md border px-3 py-2 text-left text-sm wrap-anywhere hover:bg-accent",
        selected && "border-ring bg-accent",
      )}
    >
      <span className="font-medium">{option.label}</span>
      {option.description !== undefined && <span className="text-xs text-muted-foreground">{option.description}</span>}
    </button>
  );
}

export function AnswerForm({
  request,
  onSent,
}: {
  request: Pick<OpenRequest, "id" | "to" | "answerPolicy"> & { input: CompactQuestion };
  onSent: () => void;
}) {
  const question = request.input;
  const client = useNiwa();
  const [viewer, setViewer] = useState<ViewerSummary | null>(null);
  const answer = useAction<{ id: string; answer: unknown }, { id: string; accepted: boolean; reason?: string }>(
    REQUEST_ANSWER,
  );
  const override = useAction<{ id: string; answer: unknown }, { answered: boolean }>(REQUEST_RESOLVE);
  const cancel = useAction<{ id: string; reason?: string }, { id: string }>(REQUEST_CANCEL);
  const [filled, setFilled] = useState<Filled>(EMPTY);
  const [problem, setProblem] = useState<string>();

  useEffect(() => {
    let active = true;
    void client
      .viewer()
      .then((v) => {
        if (active) setViewer(v);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client]);

  const isOwner = viewer?.isOwner ?? false;
  const overriding = isOwner && request.to.kind !== "owner" && request.answerPolicy !== "owner-only";
  const actionName = overriding ? REQUEST_RESOLVE : REQUEST_ANSWER;
  const allowed =
    viewer === null ||
    isOwner ||
    viewer.allowedActions === undefined ||
    viewer.allowedActions.includes(actionName);
  const canCancel =
    isOwner || viewer?.allowedActions === undefined || viewer.allowedActions.includes(REQUEST_CANCEL);

  const pending = overriding ? override.pending : answer.pending;
  const error = overriding ? override.error : answer.error;

  const submit = async (built: Built): Promise<void> => {
    if ("problem" in built) {
      setProblem(built.problem);
      return;
    }
    setProblem(undefined);
    try {
      if (overriding) {
        const res = await override.call({ id: request.id, answer: built.answer });
        if (!res.answered) setProblem("Не удалось ответить за адресата.");
      } else {
        const res = await answer.call({ id: request.id, answer: built.answer });
        if (!res.accepted) {
          setProblem(res.reason === "expired" ? "Срок ответа истёк." : "Запрос уже закрыт.");
        }
      }
      onSent();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "Не удалось отправить ответ.");
    }
  };

  const options = "options" in question ? question.options : [];
  const toggle = (id: string): void =>
    setFilled((now) => {
      const picked = now.picked.includes(id)
        ? now.picked.filter((one) => one !== id)
        : question.kind === "multi"
          ? [...now.picked, id]
          : [id];
      return { ...now, picked };
    });

  const typed = question.kind === "text" || ("allowOther" in question && (question.allowOther ?? false));
  const schema: FormSchema | undefined = question.kind === "form" ? (question.schema as FormSchema) : undefined;
  if (!allowed) return <p className="text-sm text-muted-foreground">Ответ доступен адресату запроса.</p>;

  return (
    <form
      className="flex min-w-0 flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const value =
            schema === undefined
              ? filled
              : { ...filled, form: readFields(schema, new FormData(event.currentTarget)) as JsonValue };
          void submit(answerOf(question, value));
        } catch (err) {
          setProblem(err instanceof Error ? err.message : "Проверьте заполненные поля.");
        }
      }}
    >
      {options.length > 0 && (
        <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label="Варианты ответа">
          {options.map((option) => (
            <OptionButton
              key={option.id}
              option={option}
              selected={filled.picked.includes(option.id)}
              onPick={() => toggle(option.id)}
            />
          ))}
        </div>
      )}
      {schema !== undefined && <SchemaFields schema={schema} />}
      {typed && (
        <label className="flex flex-col gap-1 text-sm">
          {question.kind === "text" ? "Ваш ответ" : "Свой вариант"}
          <textarea
            rows={2}
            value={filled.text}
            onChange={(event) => setFilled((now) => ({ ...now, text: event.target.value }))}
            className="w-full min-w-0 rounded-md border bg-background px-3 py-2"
          />
        </label>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <Button type="submit" size="sm" disabled={pending || cancel.pending}>
          {pending ? "Отправляю…" : overriding ? "Ответить за адресата" : "Ответить"}
        </Button>
        {canCancel && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || cancel.pending}
            onClick={() => {
              void cancel.call({ id: request.id }).then(() => onSent());
            }}
          >
            Отменить запрос
          </Button>
        )}
        {(problem !== undefined || error !== null || cancel.error !== null) && (
          <span role="alert" className="min-w-0 text-sm text-destructive wrap-anywhere">
            {problem ?? error?.message ?? cancel.error?.message ?? "Не удалось отправить ответ."}
          </span>
        )}
      </div>
    </form>
  );
}
