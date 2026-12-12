/** Open requests waiting for an answer. */

import { EntityLink, useCall } from "@niwa-labs/cockpit-sdk";
import { type Question } from "@niwa-labs/core";
import { Badge, Button, DataValue, fieldLabel, PageSection } from "@niwa-labs/ui-kit";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { requestOpen, type CompactQuestion, type OpenRequest } from "../actions.ts";
import { AnswerForm } from "./answer-form.tsx";
import { addressText, subjectLines } from "./answers.ts";
import { RequestHistory } from "./history.tsx";

const QUESTION_LABELS: Record<Question["kind"], string> = {
  choice: "Выбор варианта",
  multi: "Выбор нескольких вариантов",
  confirm: "Подтверждение",
  text: "Вопрос",
  form: "Форма",
  permission: "Разрешение",
};

function runIdOfRequestAddress(address: { kind: string; id?: string | undefined }): string | undefined {
  if (address.id === undefined) return undefined;
  if (address.kind === "run") return address.id;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function RequestAddress({ address }: { address: { kind: string; id?: string | undefined; harness?: string | undefined } }) {
  const runId = runIdOfRequestAddress(address);
  if (runId !== undefined) return <EntityLink entity={{ kind: "run", id: runId }} short />;
  return <>{addressText(address)}</>;
}

type FullOpenRequest = OpenRequest & { input: CompactQuestion };

function RequestCard({ request, onSent }: { request: FullOpenRequest; onSent: () => void }) {
  return (
    <article data-slot="request" data-kind={request.input.kind} className="min-w-0 flex flex-col gap-3 py-2">
      <header className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{QUESTION_LABELS[request.input.kind]}</Badge>
          <EntityLink entity={{ kind: "request", id: request.id }} label="Карточка запроса" />
        </div>
        <h3 className="mt-2 text-base font-semibold wrap-anywhere">{request.input.title}</h3>
        <ul className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {request.from && (
            <li className="flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
              <span>Отправитель ·</span>
              <RequestAddress address={request.from} />
            </li>
          )}
          <li className="flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
            <span>Адресат ·</span>
            <RequestAddress address={request.to} />
          </li>
          {request.deadline !== undefined && <li>Ответ до <DataValue field="at" value={request.deadline} /></li>}
        </ul>
      </header>
      {request.input.detail && <p className="whitespace-pre-wrap wrap-anywhere">{request.input.detail}</p>}
      {request.input.kind === "permission" && (
        <dl data-slot="subject" className="nw-fields">
          {subjectLines(request.input.subject).map(({ label, value }) => (
            <div key={label}><dt>{fieldLabel(label)}</dt><dd><DataValue field={label} value={value} /></dd></div>
          ))}
        </dl>
      )}
      <AnswerForm request={request} onSent={onSent} />
    </article>
  );
}

export function RequestsTile() { return <RequestsPage home />; }

export function RequestsPage({ home = false }: { home?: boolean } = {}) {
  const queryClient = useQueryClient();
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const cursor = cursorStack.at(-1);
  const open = useCall(
    requestOpen,
    {
      includeInput: true,
      ...(home ? { to: { kind: "owner" as const } } : {}),
      ...(cursor === undefined ? {} : { cursor }),
    },
    { refreshOn: { types: ["request.*"] } },
  );
  const reread = (): void => void queryClient.invalidateQueries({ queryKey: ["niwa", "call"] });
  const entries = open.data?.requests as unknown as Array<OpenRequest> | undefined;
  const questions = entries?.filter((entry): entry is FullOpenRequest =>
    entry.input !== undefined && (!home || entry.to.kind === "owner"),
  ) ?? [];
  const hasPager = cursorStack.length > 0 || open.data?.nextCursor !== undefined;
  if (home && open.data && questions.length === 0 && !hasPager) return null;
  return (
    <>
      <PageSection title="Ждут ответа">
        {open.isPending ? <p role="status">Загружаю запросы…</p> : open.isError ? (
          <p role="alert">Не удалось загрузить запросы.</p>
        ) : (
          <>
            {questions.length === 0 ? (
              <p className="desk-empty">Запросов без ответа нет.</p>
            ) : (
              <div data-slot="requests" className="divide-y">
                {questions.map((request) => <RequestCard key={request.id} request={request} onSent={reread} />)}
              </div>
            )}
            {hasPager && (
              <div className="flex items-center gap-2 pt-2">
                {cursorStack.length > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
                    Назад
                  </Button>
                )}
                {open.data?.nextCursor !== undefined && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCursorStack((stack) => [...stack, open.data!.nextCursor!])}
                  >
                    Дальше
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </PageSection>
      {!home && <RequestHistory />}
    </>
  );
}
