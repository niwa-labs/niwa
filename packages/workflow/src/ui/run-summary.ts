import { stepPause } from "@niwa-labs/ui-kit";
import type { RunEntry } from "../actions.ts";

/** The CLI's "about" text can contain truncated serialised output. Full results belong to the run detail. */
export function runSummary(entry: RunEntry): string {
  const about = entry.about ?? "";
  if (entry.state === "finished") {
    if (about.startsWith("failed: ")) return "Ошибка · " + about.slice(8);
    if (about === "cancelled") return "Остановлен";
    if (about === "superseded") return "Заменён ревизией";
    if (about.startsWith("superseded: ")) return "Заменён ревизией · " + about.slice(12);
    if (about.startsWith("superseded by ")) return "Заменён ревизией · " + about.slice(14);
    return "Выполнен";
  }
  if (entry.requests) return "Ждёт ответа";
  if (entry.manualPause) return "Приостановлен владельцем";
  if (entry.state === "paused") {
    const pause = stepPause(about);
    return pause ? pause.title + " · " + pause.label : about || "На паузе";
  }
  if (entry.waiting?.startsWith("sleep ")) return "Ждёт таймер";
  if (entry.waiting?.startsWith("wait ")) return "Ждёт события";
  return entry.phases?.find((phase) => phase.state === "current")?.title ?? "Выполняется";
}
