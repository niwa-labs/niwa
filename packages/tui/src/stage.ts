import { mascot, sprite, type Mood } from "./mascot.ts";
import { clean, clip, pad, ink, type Paint } from "./style.ts";
import type { Agent } from "./telemetry.ts";
import type { Store } from "./state.ts";

const moodLabels: Record<Mood, string> = {
  read: "Читает",
  edit: "Правит",
  run: "Запуск",
  board: "Доска",
  speaking: "Говорит",
  thinking: "Думает",
  waiting: "Ждёт",
  "operation-wait": "Пауза",
  blocked: "Блок",
  done: "Готово",
  killed: "Стоп",
};
export function stage(
  s: Store,
  p: Paint,
  mission: string,
  agents: Agent[],
  w: number,
  x: number,
  y: number,
  rows: number,
) {
  const out: string[] = [];
  const cols = Math.max(1, Math.min(agents.length, Math.floor(w / 15)));
  const cell = Math.floor(w / cols);
  const pages = Math.max(1, Math.floor(rows / 8));
  const chosen = agents.findIndex((a) => a.id === s.agent);
  const start = Math.floor(Math.max(0, chosen) / (pages * cols)) * pages * cols;
  agents.slice(start, start + pages * cols).forEach((a, i) => {
    const top = Math.floor(i / cols) * 8;
    const t = mascot(mission, a.name, a.role),
      focus = a.id === s.agent;
    const inner = Math.max(1, cell - 2);
    const speech = clean(a.speech ?? "");
    const text = clip(speech, Math.max(1, cell - 6));
    const bubble = speech ? "╭─ " + text + " ─╮" : "";
    const label = pad(clip((focus ? "› " : "") + clean(a.name), inner), cell, true);
    const color = s.frame % 12 < 6 ? ink.cyan : ink.ice;
    const lines = [
      p(pad(bubble, cell, true), color),
      ...sprite(t, a.mood, s.frame, p).map((row) => pad(row, cell, true)),
      p(label, focus ? ink.ice : t.color, focus ? ink.selected : undefined, true),
      p(
        pad(clip(text !== speech ? speech.length + " зн. · ↵" : moodLabels[a.mood], inner), cell, true),
        a.mood === "blocked" ? ink.error : ink.muted,
      ),
    ];
    lines.forEach((row, j) => (out[top + j] = (out[top + j] ?? "") + row));
    s.hits.push({
      kind: "agent",
      x: x + (i % cols) * cell,
      y: y + top,
      width: cell,
      height: Math.min(8, rows - top),
      id: a.id,
    });
  });
  return out;
}
