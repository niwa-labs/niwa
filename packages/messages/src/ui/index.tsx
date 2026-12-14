/**
 * Trusted UI screens for `@niwa-labs/messages`:
 * - `messages.list`: searchable inbox/history with cursor pagination and inline composer
 * - `messages.message`: message detail card with reply composer and discuss hook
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
  type UiModuleBundle,
} from "@niwa-labs/ui";
import {
  Badge,
  Button,
  ChatComposer,
  ChatMessage,
  CopyValue,
  DataValue,
  Input,
  PageSection,
  SchemaView,
} from "@niwa-labs/ui-kit";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { z } from "zod";

import { MessageKind, messageGetRef, messageListRef, messageSendRef } from "../actions.ts";
import type { MessageView } from "../actions.ts";
import { resultValue } from "../text.ts";

type MessageListOutput = z.output<typeof messageListRef.output>;

const labels: Record<z.infer<typeof MessageKind>, string> = {
  assignment: "Поручение",
  update: "Сообщение",
  question: "Вопрос",
  answer: "Ответ",
  result: "Результат",
  failure: "Ошибка",
};

function who(value: Address): string {
  if (value.kind === "owner") return "Владелец";
  if (value.kind === "session") return [value.harness, value.id].filter(Boolean).join(" · ");
  return value.id ?? value.kind;
}

function Participant({ value }: { value: Address }) {
  const { navigate } = useNavigation();
  if (value.kind === "task" && value.id) {
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("task", value.id))}>
        {value.id}
      </button>
    );
  }
  if (value.kind === "session" && value.id) {
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("session", value.id))}>
        {who(value)}
      </button>
    );
  }
  if (value.kind === "agent" && value.id) {
    return (
      <button type="button" className="underline hover:opacity-80" onClick={() => navigate(target.entity("agent", value.id))}>
        {value.id}
      </button>
    );
  }
  return <>{who(value)}</>;
}

function ComposeMessageInline({ onSent }: { onSent: (id: string) => void }) {
  const send = useAction<z.input<typeof messageSendRef.input>, { id: string }>(messageSendRef.name);
  const [open, setOpen] = useState(false);
  const [toKind, setToKind] = useState<"agent" | "owner">("agent");
  const [toId, setToId] = useState("rin");
  const [text, setText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  if (!open) {
    return (
      <div className="flex justify-end">
        <Button size="sm" onClick={() => setOpen(true)}>
          Написать сообщение
        </Button>
      </div>
    );
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setErr(null);
    const trimmed = text.trim();
    if (!trimmed) {
      setErr("Введите текст сообщения.");
      return;
    }
    const to: Address = toKind === "owner" ? { kind: "owner" } : { kind: "agent", id: toId.trim() || "rin" };
    try {
      const res = await send.call({ to, body: { type: "update", text: trimmed } });
      setText("");
      setOpen(false);
      onSent(res.id);
    } catch {
      // surfaced via send.error
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select
          value={toKind}
          onChange={(e) => setToKind(e.target.value === "owner" ? "owner" : "agent")}
          className="rounded border px-2 py-1"
        >
          <option value="agent">Агент</option>
          <option value="owner">Владелец</option>
        </select>
        {toKind === "agent" && (
          <input
            type="text"
            value={toId}
            onChange={(e) => setToId(e.target.value)}
            placeholder="Имя агента"
            className="rounded border px-2 py-1"
          />
        )}
      </div>
      <textarea
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Текст сообщения…"
        className="rounded border px-2 py-1 text-sm"
      />
      {(err || send.error) && (
        <p role="alert" className="text-sm text-destructive">
          {err ?? send.error?.message}
        </p>
      )}
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={send.pending}>
          {send.pending ? "Отправляю…" : "Отправить"}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
          Отмена
        </Button>
      </div>
    </form>
  );
}

export const MessagesListScreen = defineScreen({
  id: "messages.list",
  title: "Сообщения",
  layouts: ["full", "pane"],
  component: function MessagesListComponent({ params }: ScreenComponentProps) {
    const client = useNiwa();
    const { navigate } = useNavigation();
    const taskFilter = typeof params.task === "string" ? params.task : undefined;
    const [cursorStack, setCursorStack] = useState<string[]>([]);
    const cursor = cursorStack.at(-1);
    const [data, setData] = useState<MessageListOutput | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<Error | null>(null);
    const [filter, setFilter] = useState("");

    const reload = useCallback(async () => {
      try {
        const res = await client.call<MessageListOutput>(messageListRef.name, {
          ...(cursor === undefined ? {} : { cursor }),
          ...(taskFilter === undefined ? {} : { task: taskFilter }),
        });
        setData(res);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        setLoading(false);
      }
    }, [client, cursor, taskFilter]);

    useEffect(() => {
      void reload();
    }, [reload]);

    useLive("surface.live:slice:messages.unread", {
      onEvent: () => {
        void reload();
      },
    });

    const query = filter.trim().toLowerCase();
    const rows = data?.items.filter((message) =>
      [message.description, labels[message.kind], message.id, who(message.from), who(message.to), message.task]
        .join(" ")
        .toLowerCase()
        .includes(query),
    );

    return (
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <label className="flex w-full max-w-lg flex-col gap-1 text-sm">
            Поиск по тексту, участнику или задаче
            <Input
              type="search"
              className="w-full rounded-md border bg-background px-3 py-2"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </label>
          <ComposeMessageInline
            onSent={(id) => {
              void reload();
              navigate(target.entity("message", id));
            }}
          />
        </div>
        {error !== null && data === null ? (
          <p role="alert">Не удалось загрузить сообщения.</p>
        ) : loading && rows === undefined ? (
          <p role="status">Загружаю сообщения…</p>
        ) : (
          <>
            {!rows || rows.length === 0 ? (
              <p>{query ? "По этому запросу ничего не найдено." : "Сообщений пока нет."}</p>
            ) : (
              <ul className="divide-y">
                {rows.map((message) => {
                  const subject = message.description;
                  const truncated =
                    message.kind === "result" && /^\{\s*"[^"]+"\s*:/.test(subject) && subject.endsWith("…");
                  return (
                    <li key={message.id} className="min-w-0 flex flex-col gap-1 py-2">
                      <button
                        type="button"
                        className="text-left text-base font-semibold wrap-anywhere hover:underline"
                        onClick={() => navigate(target.entity("message", message.id))}
                      >
                        {(truncated ? "" : subject) || labels[message.kind]}
                      </button>
                      <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground wrap-anywhere">
                        <Badge variant="secondary">{labels[message.kind]}</Badge>
                        <span>
                          {who(message.from)} → {who(message.to)}
                        </span>
                        {message.task && (
                          <button
                            type="button"
                            className="underline hover:opacity-80"
                            onClick={() => navigate(target.entity("task", message.task!))}
                          >
                            Связанная задача
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
            {(cursorStack.length > 0 || data?.nextCursor !== undefined) && (
              <div className="flex items-center gap-2 pt-2">
                {cursorStack.length > 0 && (
                  <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
                    Назад
                  </Button>
                )}
                {data?.nextCursor !== undefined && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setCursorStack((stack) => [...stack, data.nextCursor!])}
                  >
                    Дальше
                  </Button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  },
});

function Reply({ message, question }: { message: MessageView; question: string | undefined }) {
  const { navigate } = useNavigation();
  const send = useAction<z.input<typeof messageSendRef.input>, { id: string }>(messageSendRef.name);
  return (
    <ChatComposer
      placeholder={`Ответить · ${who(message.from)}`}
      sendLabel="Ответить"
      toolbar={
        send.data && (
          <button
            type="button"
            className="text-sm underline hover:opacity-80"
            onClick={() => navigate(target.entity("message", send.data!.id))}
          >
            Ответ отправлен ↗
          </button>
        )
      }
      onSend={async (text) => {
        await send.call({
          to: message.from,
          ...(message.task ? { task: message.task } : {}),
          body: { type: "answer", text, ...(question ? { question } : {}) },
        });
      }}
    />
  );
}

export const MessageDetailScreen = defineScreen({
  id: "messages.message",
  title: "Сообщение",
  layouts: ["full", "pane", "card"],
  component: function MessageDetailComponent({ params }: ScreenComponentProps) {
    const client = useNiwa();
    const { navigate } = useNavigation();
    const id = typeof params.id === "string" ? params.id : "";
    const [data, setData] = useState<MessageView | null>(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<Error | null>(null);

    const reload = useCallback(async () => {
      if (!id) return;
      try {
        const res = await client.call<MessageView>(messageGetRef.name, { id, detail: "full" });
        setData(res);
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        setLoading(false);
      }
    }, [client, id]);

    useEffect(() => {
      setLoading(true);
      void reload();
    }, [reload]);

    useLive(`surface.live:entity:message:${id}`, {
      enabled: id.length > 0,
      onEvent: () => {
        void reload();
      },
    });

    if (loading && data === null) return <p role="status">Загружаю сообщение…</p>;
    if (error !== null || data === null) return <p role="alert">Не удалось загрузить сообщение.</p>;

    const { body } = data;
    const bodyText =
      body.text ??
      (body.type === "failure"
        ? (body.reason ?? "")
        : body.type === "result" && body.data !== undefined
          ? JSON.stringify(body.data)
          : "");
    const result = body.type === "result" ? resultValue(bodyText) : undefined;
    const largeResult =
      body.type === "result" &&
      bodyText.startsWith("The result is ") &&
      bodyText.includes("too large to carry in a message: it is kept as an artifact") &&
      data.task !== undefined;
    const attachment =
      body.type === "result" &&
      (body.data === bodyText || (result !== undefined && JSON.stringify(body.data) === JSON.stringify(result)))
        ? undefined
        : body.data;
    const question = "question" in body ? body.question : undefined;

    return (
      <article className="desk-page flex flex-col gap-4" data-slot="message-page">
        <header className="min-w-0 flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-2xl font-semibold">{labels[body.type]}</h2>
            <CopyValue value={data.id} name="Скопировать номер сообщения" />
          </div>
        </header>
        {largeResult ? (
          <p>Полный результат доступен в карточке связанной задачи.</p>
        ) : result === undefined ? (
          <ChatMessage mine={data.from.kind === "owner"} author={<Participant value={data.from} />} text={bodyText} />
        ) : (
          <PageSection title="Итог">
            <DataValue value={result} />
          </PageSection>
        )}
        <PageSection title="О сообщении">
          <dl className="nw-fields">
            <div>
              <dt>Отправитель</dt>
              <dd>
                <Participant value={data.from} />
              </dd>
            </div>
            <div>
              <dt>Получатель</dt>
              <dd>
                <Participant value={data.to} />
              </dd>
            </div>
            {data.task && (
              <div>
                <dt>Задача</dt>
                <dd>
                  <button
                    type="button"
                    className="underline hover:opacity-80"
                    onClick={() => navigate(target.entity("task", data.task!))}
                  >
                    {data.task}
                  </button>
                </dd>
              </div>
            )}
            {"kind" in body && body.kind && (
              <div>
                <dt>Вид работы</dt>
                <dd>{body.kind}</dd>
              </div>
            )}
            {"reason" in body && body.reason && body.reason !== bodyText && (
              <div>
                <dt>Причина</dt>
                <dd>
                  <DataValue value={body.reason} />
                </dd>
              </div>
            )}
          </dl>
        </PageSection>
        {"result" in body && body.result !== undefined && (
          <PageSection title="Ожидаемый результат">
            <SchemaView schema={body.result} />
          </PageSection>
        )}
        {attachment !== undefined && (
          <PageSection title="Приложение">
            <DataValue value={attachment} />
          </PageSection>
        )}
        {data.from.kind !== "owner" && <Reply key={data.id} message={data} question={question} />}
        <PageSection title="Обсудить с агентом">
          <DiscussDraft
            draft={{
              target: target.entity("message", data.id),
              refs: [{ kind: "message", id: data.id }],
              text: `Обсудить сообщение ${data.id}`,
            }}
          />
        </PageSection>
      </article>
    );
  },
});

const bundle: UiModuleBundle = {
  id: "messages",
  screens: {
    "messages.list": MessagesListScreen,
    "messages.message": MessageDetailScreen,
  },
};

export default bundle;
