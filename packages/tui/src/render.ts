import { encodeProgressHuman } from "@niwa-labs/surface/encoders";
import {
  computeForecastPrefill,
  displayWidth,
  MAX_PROGRESS_DEPTH,
  truncateToWidth,
  escapeForTerminal,
  formatMeasure,
  type GlanceDoc,
  type Item,
  type ProgressNode,
  type ProgressSummary,
} from "@niwa-labs/surface";
import { tabs, uri, type Store } from "./state.ts";
const severity = { urgent: "! Срочно", act: "◆ Решение", notice: "△ Важно", info: "i Инфо", quiet: "○ Тихо" };
const clean = escapeForTerminal;
const fit = (value: string, width: number) => truncateToWidth(clean(value), width);
const facts = (i: Item) => i.measures.map((m) => formatMeasure(m, Date.now())).join(" · ");
function scope(doc?: GlanceDoc) {
  const s = doc?.scope;
  return (
    s?.reason ??
    s?.rootName ??
    s?.session ??
    s?.run ??
    s?.root ??
    (s?.kind === "global" ? "Все проекты" : "Нет привязки")
  );
}
export function plain(doc: GlanceDoc) {
  if (doc.view === "progress") return encodeProgressHuman(doc, { ansi: false }) + "\n";
  return (
    [
      scope(doc),
      ...doc.sections.flatMap((s) => [
        [s.title ?? s.id, s.total ?? "?", s.status, s.error].filter((v) => v !== undefined).join(" · "),
        ...(s.status === "unavailable"
          ? []
          : s.items.map((i) =>
              [severity[i.severity], i.title || i.short, i.subtitle, facts(i), uri(i)].filter(Boolean).join(" · "),
            )),
      ]),
    ]
      .map(clean)
      .join("\n") + "\n"
  );
}
function bounded({ done, total }: Pick<ProgressNode, "done" | "total">) {
  if (done == null || !total || total < 0) return "";
  const n = Math.max(0, Math.min(10, Math.floor((10 * done) / total)));
  return "[" + "#".repeat(n) + "-".repeat(10 - n) + "] " + done + "/" + total;
}
function forecasts(value: ProgressNode | ProgressSummary) {
  const summary = "unit" in value;
  const done = summary
    ? !!value.total && value.done !== undefined && value.done >= value.total
    : value.state === "done";
  const source =
    value.estimateSource === "plan" ? " · план" : value.estimateSource === "history" ? " · история" : "";
  const lines: string[] = [];
  function metric(actual: number | undefined, estimate: number | undefined, unit: string) {
    const f = computeForecastPrefill({ actual: actual ?? 0, estimate, done });
    if (!f) return;
    if (actual === undefined) {
      lines.push("~" + f.estimate + unit + source);
    } else if (f.overrun) {
      lines.push("! " + f.actual + "/~" + f.estimate + unit + " · +" + (f.actual - f.estimate) + source);
    } else {
      const n = done ? 10 : Math.min(9, Math.round(10 * f.ratio));
      const bar = "[" + "=".repeat(n) + "-".repeat(10 - n) + "]";
      lines.push(bar + " ~" + f.actual + "/" + f.estimate + unit + source);
    }
  }
  metric(value.toolCalls ?? 0, value.estimatedCalls, " calls");
  const rounds = summary ? (value.unit === "rounds" ? value.totalWork : undefined) : (value.rounds ?? 0);
  metric(rounds, value.estimatedRounds, "r");
  return lines;
}
export function progressLines(p: ProgressSummary) {
  const lower = p.unit === "lower-bound";
  const sign = lower ? "≥" : "=";
  const lines = [
    clean(
      [
        "C" + sign + p.criticalSteps + " " + p.unit,
        "W" + sign + p.totalWork,
        "P=" + (lower || p.parallelism === null ? "—" : p.parallelism + "×"),
        p.toolCalls != null && !p.estimatedCalls && p.toolCalls + " calls",
      ]
        .filter(Boolean)
        .join(" · "),
    ),
  ];
  const fact = bounded(p);
  if (fact) lines.push(fact);
  lines.push(...forecasts(p));
  const b = p.bottleneck;
  if (b) lines.push(clean("◆ Узкое место · " + b.title + (b.owner ? " @" + b.owner : "")));
  function branches(nodes: readonly ProgressNode[], prefix: string, depth: number) {
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1;
      const meta = [
        n.title,
        n.state,
        bounded(n),
        n.rounds != null && !n.estimatedRounds && n.rounds + "r",
        n.toolCalls != null && !n.estimatedCalls && n.toolCalls + " calls",
        n.activeTool,
        n.owner && "@" + n.owner,
      ];
      lines.push(
        prefix + (last ? "└─ " : "├─ ") + (n.critical ? "* " : "") + clean(meta.filter(Boolean).join(" · ")),
      );
      const indent = prefix + (last ? "   " : "│  ");
      for (const forecast of forecasts(n)) lines.push(indent + forecast);
      if (n.children && depth < MAX_PROGRESS_DEPTH) branches(n.children, indent, depth + 1);
    });
  }
  branches(p.tree, "", 1);
  return lines;
}
function wrap(line: string, width: number, safe = false) {
  const rows: string[] = [];
  let row = "";
  for (const { segment } of new Intl.Segmenter().segment(safe ? line : clean(line))) {
    if (displayWidth(segment) > width) continue;
    if (displayWidth(row + segment) > width) {
      rows.push(row);
      row = "";
    }
    row += segment;
  }
  return [...rows, row];
}
export function render(s: Store, cols: number, height: number) {
  const w = Math.max(1, cols - 1),
    split = cols >= 92 && !s.options.compact;
  const left = split ? Math.floor(w * 0.5) : w;
  const rows = s.rows,
    item = s.item;
  const selected = rows.findIndex((i) => i.id === item?.id);
  const top = Math.max(0, selected - Math.max(0, height - 7));
  const age = s.checked ? Math.max(0, Math.floor((Date.now() - s.checked) / 1000)) + " с" : "";
  const status = s.status === "live" ? "● live" : s.status === "stale" ? "△ stale " + age : "× нет связи " + age;
  const measures = s.doc?.sections.flatMap((x) => x.items.flatMap((i) => i.measures)) ?? [];
  const nearest =
    measures
      .filter((m) => m.kind === "time" && m.meaning !== "since")
      .sort((a, b) => (a.kind === "time" && b.kind === "time" ? a.at - b.at : 0))[0] ??
    measures.find((m) => m.kind === "capacity");
  const paint = (v: string, fg: string) => (s.options.color ? "\x1b[" + fg + "m" + v + "\x1b[0m" : v);
  const tabBar = tabs.map((t, i) => (i === s.tab ? "[" + t + "]" : i + 1 + " " + t)).join("  ");
  const lines = [
    paint(
      fit([status, scope(s.doc), nearest && formatMeasure(nearest, Date.now())].filter(Boolean).join(" · "), w),
      "1;38;2;122;201;255",
    ),
    fit(displayWidth(tabBar) > w && s.tab >= 0 ? "[" + (s.tab + 1) + " " + tabs[s.tab] + "]  · Tab →" : tabBar, w),
    fit(
      s.view +
        " · " +
        (s.view === "progress" && selected >= 0 ? selected + 1 + "/" + rows.length : rows.length) +
        (s.filter || s.filtering ? "  / " + s.filter : "") +
        "  " +
        (s.doc?.sections.find((x) => x.error)?.error ?? ""),
      w,
    ),
  ];
  const dialog = s.dialog;
  const detailWidth = split ? w - left - 3 : w;
  const details = item
    ? [
        ...(item.progress ? [] : [item.title]),
        item.subtitle ?? item.short,
        severity[item.severity],
        facts(item),
        uri(item),
        item.subject.kind === "request" ? "a Ответить" : item.subject.kind === "operation" ? "a Сверить" : "",
        "o Открыть в Cockpit",
      ]
        .filter(Boolean)
        .flatMap((l) => wrap(l, detailWidth))
    : [];
  if (item?.progress) {
    const activity = progressLines(item.progress).flatMap((line) => {
      const color =
        line.startsWith("◆") || /^[ │]*! /.test(line)
          ? "38;2;243;186;112"
          : line.includes("─ * ") || line.startsWith("C")
            ? "1;38;2;125;203;255"
            : "38;2;180;203;233";
      return wrap(line, detailWidth, true).map((text) => paint(text, color));
    });
    details.unshift(fit(item.title, detailWidth), ...activity);
  }
  const room = Math.max(0, height - 5);
  const expanded = s.detail || (s.view === "progress" && !!item?.progress);
  const offset = Math.min(s.offset, Math.max(0, details.length - room));
  s.offset = offset;
  if (dialog) {
    const body = [
      ...dialog.description,
      ...dialog.fields.map((f, i) => (i === dialog.field ? "› " : "") + f + " · " + dialog.values[i]),
      dialog.confirm ? "Для выполнения введите ДА и Enter" : "Enter · далее   Esc · отмена",
    ].flatMap((l) => wrap(l, w));
    if (room > 0) lines.push(fit(dialog.title, w), ...body.slice(-Math.max(1, room - 1)));
  } else
    for (let j = 0; j < room; j++) {
      const i = rows[top + j];
      const active = selected === top + j;
      let label = "";
      if (i) {
        const core = i.measures
          .filter((m) => m.kind === "time" || m.kind === "count" || m.kind === "capacity")
          .map((m) => formatMeasure(m, Date.now()))
          .join(" ");
        const prefix = (active ? "› " : "  ") + (left < 34 ? severity[i.severity][0] : severity[i.severity]) + " ";
        const reason = i.short || i.title;
        const name = fit(reason, Math.max(4, left - displayWidth(prefix + core) - 2));
        label = truncateToWidth(prefix + name + " " + clean(core), left);
      } else if (j === 0) label = s.status === "live" ? "Нет совпадений" : "Данные недоступны";
      if (split) label += " ".repeat(Math.max(0, left - displayWidth(label))) + " │ " + (details[j + offset] ?? "");
      else if (expanded) label = details[j + offset] ?? "";
      lines.push(active && (!expanded || split) ? paint(label, "48;2;23;55;92;38;2;237;245;255") : label);
    }
  const reason = item?.short || item?.title || "";
  const message =
    s.message ||
    (!s.editable
      ? "Изменения заблокированы · r сверить"
      : displayWidth(reason) > left - 16
        ? reason.length + " зн. · o открыть полностью"
        : "");
  lines.push(
    fit(
      message ||
        ((split || expanded) && details.length > room
          ? "←/→ Страницы · " + (offset + 1) + "–" + (offset + room) + "/" + details.length
          : ""),
      w,
    ),
    fit(
      s.filtering
        ? "Введите фильтр · Enter применить · Esc сбросить"
        : dialog
          ? "Esc отмена · Ctrl-C выход"
          : "j/k выбор · Enter открыть · a действие · n запуск · / фильтр · g область · o web · r сверить · q выход",
      w,
    ),
  );
  return lines.slice(0, height).join("\r\n");
}
