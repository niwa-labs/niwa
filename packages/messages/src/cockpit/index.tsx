import { definePlugin, EntityLink, PageLink, useCall, useAction, useViewer, type PageProps } from "@niwa-labs/cockpit-sdk";
import type { Address } from "@niwa-labs/core";
import { Badge, Button, ChatComposer, ChatMessage, Input, CopyValue, DataValue, PageSection, SchemaView } from "@niwa-labs/ui-kit";
import { useState } from "react";
import type { z } from "zod";

import { MessageKind, messageSendRef, messageGetRef, messageListRef } from "../actions.ts";
import type { MessageView } from "../actions.ts";
import { resultValue } from "../text.ts";

const labels: Record<z.infer<typeof MessageKind>, string> = {
  assignment: "Поручение",
  update: "Сообщение",
  question: "Вопрос",
  answer: "Ответ",
  result: "Результат",
  failure: "Ошибка",
};
const refreshOn = { types: ["message.*"] };

function who(value: Address): string {
  if (value.kind === "owner") return "Владелец";
  if (value.kind === "session") return [value.harness, value.id].filter(Boolean).join(" · ");
  return value.id ?? value.kind;
}

function Participant({ value }: { value: Address }) {
  if (value.kind === "task" && value.id) return <EntityLink entity={{ kind: "task", id: value.id }} short />;
  if (value.kind === "session" && value.id) return <EntityLink entity={value.id} label={who(value)} />;
  return <>{who(value)}</>;
}

function Messages() {
  const [cursorStack, setCursorStack] = useState<string[]>([]);
  const cursor = cursorStack.at(-1);
  const inbox = useCall(messageListRef, cursor === undefined ? {} : { cursor }, { refreshOn });
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const rows = inbox.data?.items.filter((message) =>
    [message.description, labels[message.kind], message.id, who(message.from), who(message.to), message.task]
      .join(" ").toLowerCase().includes(query),
  );
  return (
    <>
      <label className="flex w-full max-w-lg flex-col gap-1 text-sm">
        Поиск по тексту, участнику или задаче
        <Input
          type="search"
          className="w-full rounded-md border bg-background px-3 py-2"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </label>
      {inbox.isError ? (
        <p role="alert">Не удалось загрузить сообщения.</p>
      ) : rows === undefined ? (
        <p role="status">Загружаю сообщения…</p>
      ) : (
        <>
          {rows.length === 0 ? (
            <p>{query ? "По этому запросу ничего не найдено." : "Сообщений пока нет."}</p>
          ) : (
            <ul className="divide-y">
              {rows.map((message) => {
                const subject = message.description;
                // An older host can cut a result that begins with a JSON object before the closing brace.
                const truncated = message.kind === "result" && /^\{\s*"[^"]+"\s*:/.test(subject) && subject.endsWith("…");
                return (
                  <li key={message.id} className="min-w-0 flex flex-col gap-1 py-2">
                    <PageLink to={"/messages/" + encodeURIComponent(message.id)} className="text-base font-semibold wrap-anywhere hover:underline">
                      {(truncated ? "" : subject) || labels[message.kind]}
                    </PageLink>
                    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground wrap-anywhere">
                      <Badge variant="secondary">{labels[message.kind]}</Badge>
                      <span>{who(message.from)} → {who(message.to)}</span>
                      {message.task && <EntityLink entity={{ kind: "task", id: message.task }} label="Связанная задача" />}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {(cursorStack.length > 0 || inbox.data?.nextCursor !== undefined) && (
            <div className="flex items-center gap-2 pt-2">
              {cursorStack.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setCursorStack((stack) => stack.slice(0, -1))}>
                  Назад
                </Button>
              )}
              {inbox.data?.nextCursor !== undefined && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setCursorStack((stack) => [...stack, inbox.data!.nextCursor!])}
                >
                  Дальше
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}

function Message({ params }: PageProps<"/messages/$id">) {
  const viewer = useViewer();
  const message = useCall(messageGetRef, { id: params.id }, { refreshOn });
  if (message.isPending) return <p role="status">Загружаю сообщение…</p>;
  if (message.isError) return <p role="alert">Не удалось загрузить сообщение.</p>;
  const data = message.data as unknown as MessageView;
  const { body } = data;
  const bodyText =
    body.text ??
    (body.type === "failure"
      ? (body.reason ?? "")
      : body.type === "result" && body.data !== undefined
        ? JSON.stringify(body.data)
        : "");
  const result = body.type === "result" ? resultValue(bodyText) : undefined;
  const largeResult = body.type === "result" && bodyText.startsWith("The result is ") &&
    bodyText.includes("too large to carry in a message: it is kept as an artifact") && data.task !== undefined;
  const attachment = body.type === "result" && (
    body.data === bodyText || (result !== undefined && JSON.stringify(body.data) === JSON.stringify(result))
  ) ? undefined : body.data;
  const question = "question" in body ? body.question : undefined;
  return (
    <article className="desk-page" data-slot="message-page">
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
      ) : <PageSection title="Итог"><DataValue value={result} /></PageSection>}
      <PageSection title="О сообщении">
        <dl className="nw-fields">
          <div><dt>Отправитель</dt><dd><Participant value={data.from} /></dd></div>
          <div><dt>Получатель</dt><dd><Participant value={data.to} /></dd></div>
          {data.task && <div><dt>Задача</dt><dd><EntityLink entity={{ kind: "task", id: data.task }} /></dd></div>}
          {"kind" in body && body.kind && <div><dt>Вид работы</dt><dd>{body.kind}</dd></div>}
          {"reason" in body && body.reason && body.reason !== bodyText && <div><dt>Причина</dt><dd><DataValue value={body.reason} /></dd></div>}
        </dl>
      </PageSection>
      {"result" in body && body.result !== undefined && <PageSection title="Ожидаемый результат"><SchemaView schema={body.result} /></PageSection>}
      {attachment !== undefined && <PageSection title="Приложение"><DataValue value={attachment} /></PageSection>}
      {data.from.kind !== "owner" && viewer.can(messageSendRef.name) && (
        <Reply key={data.id} message={data} question={question} />
      )}
    </article>
  );
}

function Reply({ message, question }: { message: MessageView; question: string | undefined }) {
  const send = useAction<unknown, { id: string }, z.input<typeof messageSendRef.input>>(messageSendRef);
  return (
    <ChatComposer
      placeholder={"Ответить · " + who(message.from)}
      sendLabel="Ответить"
      toolbar={send.data && <PageLink to={"/messages/" + send.data.id}>Ответ отправлен ↗</PageLink>}
      onSend={text => send.mutateAsync({
        to: message.from,
        ...(message.task && { task: message.task }),
        body: { type: "answer", text, ...(question && { question }) },
      })}
    />
  );
}

export default definePlugin({
  id: "messages",
  setup(ctx) {
    ctx.pages.add({
      path: "/messages",
      title: "Сообщения",
      nav: { group: "coordination", order: 32 },
      commandHeading: true,
      component: Messages,
      commands: [{ action: "message.send", label: "Написать сообщение", preset: { body: { type: "update" } } }],
    });
    ctx.pages.add({ path: "/messages/$id", panel: true, title: "Сообщение", component: Message });
    ctx.entities.register("message", {
      label: "Сообщение",
      prefix: "msg",
      href: (id) => "/messages/" + encodeURIComponent(id),
    });
  },
});
