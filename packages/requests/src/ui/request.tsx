/** Single request detail screen owning `"request"` (`requests.request`). */

import {
  defineScreen,
  DiscussDraft,
  target,
  useLive,
  useNavigation,
  useNiwa,
  type ScreenComponentProps,
} from "@niwa-labs/ui";
import type { Answer } from "@niwa-labs/core";
import { Badge, Button, CopyValue, DataValue, PageSection, SchemaView } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";

import { REQUEST_GET, type CompactQuestion, type RequestEntity, type RequestStatus } from "../actions.ts";
import { AnswerForm } from "./answer-form.tsx";
import { addressText } from "./answers.ts";

const STATUS_LABELS: Record<RequestStatus, string> = {
  open: "Ждёт ответа",
  answered: "Есть ответ",
  cancelled: "Отменён",
  expired: "Срок истёк",
};

function AnswerValue({ input, answer }: { input: CompactQuestion; answer: Answer }) {
  if ("cancelled" in answer) return <p>Запрос отменён.</p>;
  if ("text" in answer) return <p className="whitespace-pre-wrap wrap-anywhere">{answer.text}</p>;
  if ("form" in answer) return <DataValue value={answer.form} />;
  const options = "options" in input ? input.options : [];
  if (answer.ids.length === 0) return <p>Ни один вариант не выбран.</p>;
  return (
    <ul className="list-disc flex flex-col gap-1 px-4">
      {answer.ids.map((id) => (
        <li className="wrap-anywhere" key={id}>
          {options.find((option) => option.id === id)?.label ?? id}
        </li>
      ))}
    </ul>
  );
}

interface RequestScreenParams extends Record<string, unknown> {
  readonly id: string;
}

function RequestDetailView({ params }: ScreenComponentProps<RequestScreenParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [request, setRequest] = useState<RequestEntity | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [discussOpen, setDiscussOpen] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await client.call<RequestEntity>(REQUEST_GET, { id: params.id, detail: "full" });
      setRequest(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Не удалось загрузить запрос.");
    } finally {
      setLoading(false);
    }
  }, [client, params.id]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useLive("request.*", {
    onEvent: () => void load(),
  });

  if (loading && request === null) {
    return (
      <p role="status" className="p-4 text-sm text-muted-foreground">
        Загружаю запрос…
      </p>
    );
  }
  if (error !== null || request === null) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <p role="alert" className="text-sm text-destructive">
          {error ?? "Запрос не найден."}
        </p>
        <Button size="sm" variant="outline" onClick={() => nav.navigate(target.screen("requests.inbox"))}>
          Все запросы
        </Button>
      </div>
    );
  }

  return (
    <article className="flex min-w-0 flex-col gap-4" data-slot="request-detail">
      <header className="min-w-0 flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={request.status === "answered" ? "default" : "secondary"}>
            {STATUS_LABELS[request.status]}
          </Badge>
          <CopyValue value={request.id} name="Скопировать номер запроса" />
          <Button size="xs" variant="ghost" onClick={() => setDiscussOpen((v) => !v)}>
            Обсудить
          </Button>
        </div>
        <h2 className="text-xl font-semibold wrap-anywhere">{request.input.title}</h2>
      </header>
      {discussOpen && (
        <DiscussDraft
          open={discussOpen}
          draft={{
            target: target.entity("request", request.id),
            refs: [{ kind: "request", id: request.id }],
            text: `Посмотри запрос ${request.id}: ${request.input.title}`,
          }}
          onSend={async (draft) => {
            await client.ui.discuss(draft);
            setDiscussOpen(false);
          }}
          onClose={() => setDiscussOpen(false)}
        />
      )}
      {request.input.detail && <p className="whitespace-pre-wrap text-sm wrap-anywhere">{request.input.detail}</p>}
      <dl className="nw-fields">
        {request.from && (
          <div>
            <dt>Отправитель</dt>
            <dd>{addressText(request.from)}</dd>
          </div>
        )}
        <div>
          <dt>Адресат</dt>
          <dd>{addressText(request.to)}</dd>
        </div>
        {request.deadline !== undefined && (
          <div>
            <dt>Срок ответа</dt>
            <dd>
              <DataValue value={request.deadline} field="at" />
            </dd>
          </div>
        )}
      </dl>
      {request.input.kind === "form" && (
        <PageSection title="Поля формы">
          <SchemaView schema={request.input.schema} />
        </PageSection>
      )}
      {request.input.kind === "permission" && (
        <PageSection title="Условия разрешения">
          <DataValue value={request.input.subject} />
        </PageSection>
      )}
      {request.answer !== undefined && (
        <PageSection title="Ответ">
          {request.by && (
            <p className="mb-2 text-sm text-muted-foreground wrap-anywhere">Ответил · {addressText(request.by)}</p>
          )}
          <AnswerValue input={request.input} answer={request.answer} />
        </PageSection>
      )}
      {request.status === "open" && (
        <PageSection title="Ответить">
          <AnswerForm request={request} onSent={() => void load()} />
        </PageSection>
      )}
    </article>
  );
}

export const RequestDetailScreen = defineScreen<RequestScreenParams>({
  id: "requests.request",
  title: "Запрос",
  layouts: ["full", "pane", "card"],
  component: RequestDetailView,
});
