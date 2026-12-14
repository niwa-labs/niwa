import { NiwaSpinner } from "@niwa-labs/ui";
import { useSyncExternalStore } from "react";
import { Activity, BookOpen, Moon, Sun } from "lucide-react";
import { MeasureChip, useGlance, useTheme, useNavigation, target, type ScopeHint } from "@niwa-labs/ui";
import type { WebClient } from "./client.ts";

const labels = {
  connecting: "Подключение",
  live: "На связи",
  reconnecting: "Переподключение",
  offline: "Нет связи",
};
export function Footer({ web, scope }: { web: WebClient; scope: ScopeHint }) {
  const theme = useTheme();
  const nav = useNavigation();
  const dark = theme.resolved === "dark";
  const { subscribe, snapshot } = web.connection;
  const status = useSyncExternalStore(subscribe, snapshot, snapshot);
  const data = useGlance({ placement: "cockpit.footer", scope });
  const sections = data.data?.sections ?? [];
  const items = sections.flatMap((s) => (s.status === "unavailable" ? [] : s.items));
  const stale = data.stale || sections.some((s) => s.status !== "fresh");
  return (
    <footer className="shell-footer">
      <span role="status" data-connection={status}>
        {status === "live" ? "●" : status === "offline" ? "○" : <NiwaSpinner aria-hidden />} {labels[status]}
      </span>
      <div className="footer-line">
        {stale && items.length > 0 && <span>△ Устарело</span>}
        {items.map((i) => (
          <button key={i.id} onClick={() => nav.navigate(i.open)} title={i.title}>
            {i.short || i.title}
            {i.measures.map((m, k) => (
              <MeasureChip key={k} measure={m} />
            ))}
          </button>
        ))}
        {!items.length && (data.error || stale) && (
          <button onClick={data.refetch}>Сводка недоступна · Повторить</button>
        )}
      </div>
      <button aria-label="Журнал" title="Журнал" onClick={() => nav.navigate(target.screen("host.journal"))}>
        <BookOpen size={15} />
      </button>
      <button
        aria-label="Диагностика"
        title="Диагностика"
        onClick={() => nav.navigate(target.screen("host.diagnostics"))}
      >
        <Activity size={15} />
      </button>
      <button
        aria-label={dark ? "Светлая тема" : "Тёмная тема"}
        title="Сменить тему"
        onClick={() => web.changeTheme(dark ? "light" : "dark")}
      >
        {dark ? <Sun size={15} /> : <Moon size={15} />}
      </button>
    </footer>
  );
}
