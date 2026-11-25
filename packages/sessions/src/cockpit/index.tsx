/** The cockpit module of the sessions plugin: the list of sessions and the transcript of one. */

import { definePlugin } from "@niwa-labs/cockpit-sdk";

import { SessionPage, SessionsPage, SessionsTile } from "./pages.tsx";

export default definePlugin({
  id: "sessions",
  setup(ctx) {
    ctx.pages.add({
      path: "/sessions",
      title: "Сессии",
      nav: { order: 20 },
      commandHeading: true,
      commands: [{ action: "session.start", label: "Начать сессию" }],
      component: SessionsPage,
    });
    ctx.pages.add({
      path: "/sessions/$sessionId",
      title: "Сессия",
      homePanel: "fit",
      commands: ({ params }) => [
        { action: "session.send", label: "Отправить сообщение", preset: { session: params.sessionId } },
        { action: "session.resume", label: "Продолжить сессию", preset: { session: params.sessionId } },
        { action: "session.recovery-inspect", label: "Проверить возможность восстановления", preset: { session: params.sessionId } },
        { action: "session.recover", label: "Восстановить диалог с новыми правами", preset: { session: params.sessionId } },
        { action: "session.interrupt", label: "Прервать ход", preset: { session: params.sessionId } },
      ],
      component: SessionPage,
    });
    if (ctx.viewer.can("session.list"))
      ctx.slots.register("home.tile", { key: "sessions", order: 5, component: SessionsTile });
    ctx.entities.register("session", {
      label: "Сессия",
      prefix: "s",
      href: (id) => `/sessions/${encodeURIComponent(id)}`,
    });
  },
});
