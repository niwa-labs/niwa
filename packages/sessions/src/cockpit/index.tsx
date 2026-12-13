/** The cockpit module of the sessions plugin: the list of sessions and the transcript of one. */

import { definePlugin } from "@niwa-labs/cockpit-sdk";

import { SessionPage, SessionsPage, SessionsTile } from "./pages.tsx";

export default definePlugin({
  id: "sessions",
  setup(ctx) {
    ctx.pages.add({
      path: "/sessions",
      title: "Сессии",
      nav: { group: "execution", order: 20 },
      commandHeading: true,
      commands: [{ action: "session.start", label: "Начать сессию" }],
      component: SessionsPage,
    });
    ctx.pages.add({
      path: "/sessions/$sessionId",
      title: "Сессия",
      homePanel: "fit",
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
