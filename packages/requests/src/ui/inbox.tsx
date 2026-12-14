/** Open requests queue and request history screen (`requests.inbox`). */

import { defineScreen, target, useLive, useNavigation, useNiwa, type ScreenComponentProps } from "@niwa-labs/ui";
import type { Question } from "@niwa-labs/core";
import { Badge, Button, DataValue, fieldLabel, PageSection } from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState } from "react";
import type { z } from "zod";

import {
  REQUEST_LIST,
  REQUEST_OPEN,
  type CompactQuestion,
  type OpenRequest,
  type RequestListItem,
  type RequestStatus,
} from "../actions.ts";

type RequestListEntry = z.output<typeof RequestListItem>;
import { AnswerForm } from "./answer-form.tsx";
import { addressText, subjectLines } from "./answers.ts";

const QUESTION_LABELS: Record<Question["kind"], string> = {
  choice: "Выбор варианта",
  multi: "Выбор нескольких вариантов",
  confirm: "Подтверждение",
  text: "Вопрос",
  form: "Форма",
  permission: "Разрешение",
};

const STATUS_LABELS: Record<RequestStatus, string> = {
  open: "Ждёт ответа",
  answered: "Есть ответ",
  cancelled: "Отменён",
  expired: "Срок истёк",
};

const CLOSED_STATES = ["answered", "cancelled", "expired"] as const;

type FullOpenRequest = OpenRequest & { input: CompactQuestion };

function runIdOfRequestAddress(address: { kind: string; id?: string | undefined }): string | undefined {
  if (address.id === undefined) return undefined;
  if (address.kind === "run") return address.id;
  if (address.kind === "client" && address.id.startsWith("run:")) return address.id.slice(4);
  if (/^run-[0-9a-z-]+$/i.test(address.id)) return address.id;
  return undefined;
}

function RequestAddressLink({
  address,
}: {
  address: { kind: string; id?: string | undefined; harness?: string | undefined };
}) {
  const nav = useNavigation();
  const runId = runIdOfRequestAddress(address);
  if (runId !== undefined) {
    return (
      <button
        type="button"
        className="font-mono text-primary hover:underline"
        onClick={() => nav.navigate(target.entity("run", runId))}
      >
        {runId}
      </button>
    );
  }
  return <>{addressText(address)}</>;
}

function RequestCard({ request, onSent }: { request: FullOpenRequest; onSent: () => void }) {
  const nav = useNavigation();
  return (
    <article data-slot="request" data-kind={request.input.kind} className="min-w-0 flex flex-col gap-3 py-3">
      <header className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={request.input.kind === "permission" ? "destructive" : "secondary"}>
            {QUESTION_LABELS[request.input.kind]}
          </Badge>
          <button
            type="button"
            className="text-xs font-mono text-primary hover:underline"
            onClick={() => nav.navigate(target.entity("request", request.id))}
          >
            {request.id}
          </button>
        </div>
        <h3 className="mt-2 text-base font-semibold wrap-anywhere">{request.input.title}</h3>
        <ul className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {request.from && (
            <li className="flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
              <span>Отправитель ·</span>
              <RequestAddressLink address={request.from} />
            </li>
          )}
          <li className="flex min-w-0 flex-wrap items-center gap-1.5 wrap-anywhere">
            <span>Адресат ·</span>
            <RequestAddressLink address={request.to} />
          </li>
          {request.deadline !== undefined && (
            <li>
              Ответ до <DataValue field="at" value={request.deadline} />
            </li>
          )}
        </ul>
      </header>
      {request.input.detail && <p className="whitespace-pre-wrap text-sm wrap-anywhere">{request.input.detail}</p>}
      {request.input.kind === "permission" && (
        <dl data-slot="subject" className="nw-fields">
          {subjectLines(request.input.subject).map(({ label, value }) => (
            <div key={label}>
              <dt>{fieldLabel(label)}</dt>
              <dd>
                <DataValue field={label} value={value} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <AnswerForm request={request} onSent={onSent} />
    </article>
  );
}

interface RequestsInboxParams extends Record<string, unknown> {
  readonly status?: RequestStatus;
  readonly cursor?: string;
}

function RequestsInboxView({ params, layout }: ScreenComponentProps<RequestsInboxParams>) {
  const client = useNiwa();
  const nav = useNavigation();
  const [cursorStack, setCursorStack] = useState<string[]>(params.cursor ? [params.cursor] : []);
  const cursor = cursorStack.at(-1);
  const [openRows, setOpenRows] = useState<FullOpenRequest[] | null>(null);
  const [openNext, setOpenNext] = useState<string | undefined>();
  const [openError, setOpenError] = useState<string | null>(null);

  const [historyStatus, setHistoryStatus] = useState<"" | (typeof CLOSED_STATES)[number]>(
    params.status && params.status !== "open" ? params.status : "",
  );
  const [historyStack, setHistoryStack] = useState<string[]>([]);
  const historyCursor = historyStack.at(-1);
  const [historyRows, setHistoryRows] = useState<RequestListEntry[] | null>(null);
  const [historyNext, setHistoryNext] = useState<string | undefined>();
  const [historyError, setHistoryError] = useState<string | null>(null);

  const loadOpen = useCallback(async () => {
    setOpenError(null);
    try {
      const res = await client.call<{ requests: OpenRequest[]; nextCursor?: string }>(REQUEST_OPEN, {
        includeInput: true,
        ...(cursor === undefined ? {} : { cursor }),
      });
      const full = res.requests.filter((entry): entry is FullOpenRequest => entry.input !== undefined);
      setOpenRows(full);
      setOpenNext(res.nextCursor);
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : "Не удалось загрузить запросы.");
    }
  }, [client, cursor]);

  const loadHistory = useCallback(async () => {
    if (layout === "pane") return;
    setHistoryError(null);
    try {
      const res = await client.call<{ items: RequestListEntry[]; nextCursor?: string }>(REQUEST_LIST, {
        ...(historyStatus ? { status: historyStatus } : { allStatuses: true }),
        ...(historyCursor === undefined ? {} : { cursor: historyCursor }),
      });
      setHistoryRows(res.items.filter((item) => item.status !== "open"));
      setHistoryNext(res.nextCursor);
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : "Не удалось загрузить историю запросов.");
    }
  }, [client, historyStatus, historyCursor, layout]);

  useEffect(() => {
    void loadOpen();
  }, [loadOpen]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  useLive("request.*", {
    onEvent: () => {
      void loadOpen();
      void loadHistory();
    },
  });

  const refreshAll = () => {
    void loadOpen();
    void loadHistory();
  };

  return (
    <div className="flex min-w-0 flex-col gap-4" data-slot="requests-inbox">
      <PageSection title="Ждут ответа">
        {openError ? (
          <p role="alert" className="text-sm text-destructive">
            {openError}
          </p>
        ) : openRows === null ? (
          <p role="status" className="text-sm text-muted-foreground">
            Загружаю запросы…
          </p>
        ) : openRows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Запросов без ответа нет.</p>
        ) : (
          <div data-slot="requests" className="divide-y">
            {openRows.map((request) => (
              <RequestCard key={request.id} request={request} onSent={refreshAll} />
            ))}
          </div>
        )}
        {(cursorStack.length > 0 || openNext !== undefined) && (
          <div className="flex items-center gap-2 pt-2">
            {cursorStack.length > 0 && (
              <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
                Назад
              </Button>
            )}
            {openNext !== undefined && (
              <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => [...stack, openNext])}>
                Дальше
              </Button>
            )}
          </div>
        )}
      </PageSection>

      {layout !== "pane" && (
        <PageSection
          title="История запросов"
          actions={
            <label className="flex flex-wrap items-center gap-2 text-sm">
              Статус
              <select
                aria-label="Статус запросов"
                className="rounded-md border bg-background px-2 py-1"
                value={historyStatus}
                onChange={(event) => {
                  setHistoryStatus(event.target.value as typeof historyStatus);
                  setHistoryStack([]);
                }}
              >
                <option value="">Все</option>
                {CLOSED_STATES.map((state) => (
                  <option value={state} key={state}>
                    {STATUS_LABELS[state]}
                  </option>
                ))}
              </select>
            </label>
          }
        >
          {historyError ? (
            <p role="alert" className="text-sm text-destructive">
              {historyError}
            </p>
          ) : historyRows === null ? (
            <p role="status" className="text-sm text-muted-foreground">
              Загружаю историю…
            </p>
          ) : historyRows.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {historyStatus ? "Запросов с таким статусом нет." : "Закрытых запросов пока нет."}
            </p>
          ) : (
            <ul className="divide-y">
              {historyRows.map((request) => (
                <li key={request.id} className="min-w-0 flex flex-col gap-1 py-2">
                  <button
                    type="button"
                    className="text-left text-base font-semibold wrap-anywhere hover:underline"
                    onClick={() => nav.navigate(target.entity("request", request.id))}
                  >
                    {request.description}
                  </button>
                  <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground wrap-anywhere">
                    <Badge variant={request.status === "answered" ? "default" : "secondary"}>
                      {STATUS_LABELS[request.status]}
                    </Badge>
                    <span>Адресат · {addressText(request.to)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {(historyStack.length > 0 || historyNext !== undefined) && (
            <div className="flex items-center gap-2 pt-2">
              {historyStack.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setHistoryStack((stack) => stack.slice(0, -1))}>
                  Назад
                </Button>
              )}
              {historyNext !== undefined && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setHistoryStack((stack) => [...stack, historyNext])}
                >
                  Дальше
                </Button>
              )}
            </div>
          )}
        </PageSection>
      )}
    </div>
  );
}

export const RequestsInboxScreen = defineScreen<RequestsInboxParams>({
  id: "requests.inbox",
  title: "Запросы",
  layouts: ["full", "pane"],
  component: RequestsInboxView,
});
