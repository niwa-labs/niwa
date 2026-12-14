import { homedir } from "node:os";
import {
  niwaFrame,
  niwaSymbol,
  encodeProgressHuman,
  escapeForTerminal,
  formatMeasure,
} from "@niwa-labs/surface/encoders";
import type { GlanceDoc, Item } from "@niwa-labs/surface";
import { tabs, uri, type Store } from "./state.ts";
import {
  depth,
  ink,
  clean as safe,
  clip,
  pad,
  palette,
  wrap,
  width,
  link,
  spinner,
  type Paint,
} from "./style.ts";
import { progressLines, forecast, pools, pulse, slots, waterfall } from "./charts.ts";
import { toolMood } from "./mascot.ts";
import { stage } from "./stage.ts";
import { previewStage, type Agent } from "./telemetry.ts";
export { progressLines };
const severity = { urgent: "! Срочно", act: "◆ Решение", notice: "△ Важно", info: "i Инфо", quiet: "○ Тихо" };
const clean = escapeForTerminal;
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
              [severity[i.severity], i.title || i.short, i.subtitle, facts(i), uri(i)]
                .filter(Boolean)
                .join(" · "),
            )),
      ]),
    ]
      .map(clean)
      .join("\n") + "\n"
  );
}

const logo = [
  "███╗   ██╗ ██╗ ██╗    ██╗  █████╗ ",
  "████╗  ██║ ██║ ██║    ██║ ██╔══██╗",
  "██╔██╗ ██║ ██║ ██║ █╗ ██║ ███████║",
  "██║╚██╗██║ ██║ ██║███╗██║ ██╔══██║",
  "██║ ╚████║ ██║ ╚███╔███╔╝ ██║  ██║",
  "╚═╝  ╚═══╝ ╚═╝  ╚══╝╚══╝  ╚═╝  ╚═╝",
];
const signal = { urgent: ink.error, act: ink.warn, notice: ink.violet, info: ink.sky, quiet: ink.muted };
function box(title: string, body: string[], w: number, h: number, p: Paint, active = false) {
  if (h < 3 || w < 6) return Array.from({ length: Math.max(h, 0) }, (_, i) => pad(body[i] ?? "", w));
  const edge = (s: string) => p(s, active ? ink.sky : ink.edge);
  const label = clip(" " + title + " ", w - 5);
  return [
    edge("╭─") +
      p(label, active ? ink.ice : ink.cyan, undefined, true) +
      edge("─".repeat(w - width(label) - 3) + "╮"),
    ...Array.from({ length: h - 2 }, (_, i) => edge("│") + " " + pad(body[i] ?? "", w - 4) + " " + edge("│")),
    edge("╰" + "─".repeat(w - 2) + "╯"),
  ];
}
function tabLine(s: Store, p: Paint, w: number, y: number) {
  const sections = s.doc?.sections;
  const counts = [
    undefined,
    sections?.find((x) => x.id === "decisions")?.total,
    sections?.find((x) => x.id === "continue")?.total,
    s.telemetry.pools?.length,
    s.telemetry.missions?.length,
    undefined,
  ];
  const labels = tabs.map((name, i) => {
    const count = s.demo && i === 4 ? 1 : (counts[i] ?? (i === s.tab ? s.rows.length : undefined));
    return " " + (i + 1) + " " + name + (count != null ? " " + count : "") + " ";
  });
  const narrow = width(labels.join(" ")) + 2 > w;
  let line = "";
  labels.forEach((text, i) => {
    const active = s.tab === i;
    const label =
      narrow && !active ? " " + (i + 1) + " " : active && p("x", ink.sky) === "x" ? "[" + text + "]" : text;
    if (narrow && w < 36 && !active) return;
    const x = width(line) + 1;
    s.hits.push({ x, y, width: width(label), height: 1, kind: "tab", key: String(i + 1) });
    line += p(label, active ? ink.bar : ink.muted, active ? ink.sky : ink.bar, active) + " ";
  });
  return line;
}
function list(s: Store, p: Paint, w: number, h: number, x: number, y: number) {
  const rows = s.rows,
    chosen = s.item?.id;
  const start = Math.max(0, rows.findIndex((i) => i.id === chosen) - h + 1);
  const streams = s.doc?.sections.find((section) => section.id === "streams")?.items;

  return rows.slice(start, start + Math.max(0, h)).map((item, i) => {
    const focus = item.id === chosen;
    const stream = s.view === "progress" && streams?.includes(item);
    const prefix = (focus ? "› " : "  ") + (stream ? "↳ Поток" : severity[item.severity][0]) + " ";
    const data = safe(facts(item));
    const name = pad(safe(item.short || item.title), Math.max(4, w - width(prefix + data) - 1));
    s.hits.push({ kind: "row", id: item.id, x, y: y + i, width: w, height: 1 });
    return p(
      pad(prefix + name + " " + data, w),
      focus ? ink.ice : stream ? ink.dim : signal[item.severity],
      focus ? ink.selected : undefined,
      focus,
    );
  });
}
function inspectAgent(agent: Agent, p: Paint) {
  const lines = [p(safe(agent.name + " · " + agent.role), ink.ice)];
  if (agent.speech) lines.push(agent.speech.length + " зн. · ←/→ читать полностью", safe(agent.speech));
  else lines.push(safe(agent.state ?? ""));
  return lines;
}
function inspect(s: Store, p: Paint, color: boolean) {
  const i = s.item,
    lines: string[] = [];
  if (!s.demo && i) {
    const text = [i.title, i.subtitle, i.short].filter((v): v is string => !!v);
    lines.push(p(safe(i.title), ink.ice, undefined, true));
    if (i.progress) lines.push(...progressLines(i.progress, p, s.frame));
    for (const v of [...new Set(text)].slice(1)) lines.push(safe(v));
    lines.push(p(severity[i.severity], signal[i.severity]), safe(facts(i)));
    if (i.subject.kind === "request") lines.push("a Ответить");
    if (i.subject.kind === "operation") lines.push("a Сверить");
  }
  if (!s.demo && (i || s.telemetry.url))
    lines.push(
      link(
        p("↗ Cockpit  ·  o", ink.sky),
        color && s.telemetry.target === (i && uri(i)) ? s.telemetry.url : undefined,
      ),
    );
  return lines.filter(Boolean);
}
export function render(s: Store, cols: number, height: number, env: NodeJS.ProcessEnv = process.env) {
  const w = Math.max(0, cols - 1);
  s.hits = [];
  if (!w || height < 1) return "";
  const bits = depth(s.options.color, env),
    p = palette(bits);
  const compact = s.options.compact || cols < 64,
    split = !compact && cols >= 96,
    ultra = split && cols >= 136 && height >= 30;
  const swarm = s.view === "missions",
    home = s.view === "home",
    progress = s.view === "progress",
    ops = s.view === "ops";
  const t = s.demo ? previewStage(s.frame) : s.telemetry;
  const host = s.telemetry.host;
  const samples = s.demo
    ? Array.from({ length: 48 }, (_, i) => (i * 7 + Math.floor(s.frame / 4)) % 13)
    : s.samples;
  const chart = pulse(samples, Math.min(42, Math.max(1, w - 1)));
  const dot = s.frame % 12 < 6 ? "●" : "◉";
  const age = s.checked ? " " + Math.floor((Date.now() - s.checked) / 1000) + "с" : "";
  const status =
    s.status === "live"
      ? p(dot + " live", ink.ok)
      : p((s.status === "stale" ? "△ stale" : "× нет связи") + age, ink.warn);
  const project = safe(s.doc?.scope.worktree ?? s.doc?.scope.rootPath ?? scope(s.doc)).replace(
    homedir() + "/",
    "~/",
  );
  const kpi = host
    ? p(
        "↑ " +
          Math.floor(host.uptimeMs / 60000) +
          " мин  ·  #" +
          host.seq +
          "  ·  " +
          host.pluginCount +
          " плагинов",
        ink.muted,
      )
    : "";
  const badge =
    p(niwaSymbol + " NIWA", ink.ice, undefined, true) +
    " " +
    p(s.busy || !s.doc ? niwaFrame(s.frame / 2) : spinner(s.frame), ink.cyan);
  const lines = ultra
    ? logo.map((row, i) => pad(p(row, [ink.ice, ink.ice, ink.sky, ink.sky, ink.blue, ink.blue][i]), w, true))
    : [];
  lines.push(
    [
      badge,
      s.demo ? p("ДЕМО", ink.warn) : status,
      p(slots(s.telemetry), ink.sky),
      kpi,
      p(chart.braille, ink.cyan),
    ]
      .filter(Boolean)
      .join("   "),
  );
  lines.push(tabLine(s, p, w, lines.length + 1));
  const d = s.dialog;
  const command = s.filtering || d;
  const prompt = s.filtering
    ? "Фильтр  > " + s.filter
    : d
      ? d.confirm
        ? "Введите ДА  > " + s.message.replace("Подтверждение · ", "")
        : (d.fields[d.field] ?? "") + "  > " + (d.values[d.field] ?? "")
      : "";
  const barHeight = command && height >= 10 ? 3 : command ? 1 : 0;
  const h = Math.max(0, height - lines.length - barHeight - 2);
  const top = lines.length + 1;
  const expanded = s.detail || (!split && progress && !!s.item?.progress);
  const stacked = !compact && !split && !expanded && h >= 14;
  const left = split ? Math.floor((w - 1) * (swarm || home ? 0.56 : 0.46)) : w;
  const right = split ? w - left - 1 : w;
  const lh = stacked ? Math.max(10, Math.ceil(h * 0.55)) : h;
  const rh = stacked ? h - lh : h;
  const lw = Math.max(1, left - 4),
    rw = Math.max(1, right - 4);
  const agents = t.agents?.length
    ? t.agents
    : s.demo || t.mission
      ? []
      : s.rows
          .filter((i) => i.slice === "sessions.running")
          .map((i): Agent => {
            const active = i.progress?.tree.find((n) => n.state === "active");
            const tool = active?.activeTool;
            return {
              id: i.id,
              name: i.short || i.title,
              role: "session",
              mood: tool ? toolMood(tool) : "thinking",
              ...(tool ? { speech: tool } : {}),
            };
          });
  const picked = agents.find((a) => a.id === s.agent);
  const details = inspect(s, p, !!bits);
  const graphWidth = home ? rw : lw;
  const graph = pulse(samples, Math.max(1, graphWidth - 18));
  const graphs = [
    p("Δ Журнал  " + (samples.at(-1) ?? "—"), ink.muted) + "  " + p(graph.braille, ink.cyan),
    p(graph.bars, ink.sky),
  ];
  const capacity = pools(s.telemetry, p, ops ? lw : rw);
  const main: string[] = [];
  let title = (tabs[s.tab] ?? safe(s.view)) + "  /  " + s.rows.length;
  if (s.filter) title += "  ·  / " + safe(s.filter);
  if (swarm || home) {
    const mission = t.mission;
    if (swarm) {
      title = mission ? safe(mission.title) : "Свормы  /  Сессии";
      if ((t.missions?.length ?? 0) > 1)
        title =
          "[ ] " +
          ((t.missions?.findIndex((m) => m.mission === mission?.mission) ?? 0) + 1) +
          "/" +
          t.missions!.length +
          "  " +
          title;
    }
    if (agents.length && lh >= 10) {
      const stageRows = Math.min(lh - 2, swarm ? 16 : 8);
      main.push(...stage(s, p, mission?.mission ?? "host", agents, lw, 3, top + 1, stageRows));
      if (main.length < lh - 2) main.push(p("─".repeat(lw), ink.edge));
    } else if (swarm && !mission) main.push(p("Нет активных миссий  ·  v Демо-сцена", ink.muted));
    if (swarm) {
      if (s.demo || samples.length) main.push(...graphs);
      if (t.posts?.length)
        main.push(
          p("◈ Доска  /  " + t.posts.length, ink.violet),
          ...t.posts
            .slice(0, 3)
            .map((post) => safe("#" + post.seq + " " + post.author + "  " + post.preview)),
        );
      if (t.metrics) details.unshift(...waterfall(t.metrics, p, rw));
      if (s.demo)
        details.push(
          "",
          p("План  /  вызовы", ink.violet),
          forecast(12, 14, false, p),
          forecast(18, 14, false, p),
        );
    }
  }
  if (home && compact) main.push(...graphs);
  if (ops) main.push(...graphs, ...capacity.slice(0, Math.max(2, lh - 7)));
  if (progress) main.push(...graphs);
  if (!s.demo && lh - 2 > main.length && s.rows.length)
    main.push(...list(s, p, lw, lh - 2 - main.length, 3, top + 1 + main.length));
  if (!s.demo && !s.rows.length && !swarm && !(home && agents.length) && !(ops && capacity.length))
    main.push(p(s.status === "live" ? "○ Нет совпадений" : "○ Данные недоступны", ink.muted));
  if (home && !expanded) details.unshift(...graphs, ...capacity, "");
  if (ops && (expanded || capacity.length > lh - 7)) details.push(...capacity);
  if (progress && expanded && !split) details.push(...graphs);
  if (picked) details.unshift(...inspectAgent(picked, p));
  if (swarm && t.posts && !s.demo)
    details.push(...t.posts.map((post) => safe("#" + post.seq + " " + post.author + "  " + post.preview)));
  if (!details.length) {
    if (host) details.push(kpi);
    details.push(...graphs, ...capacity);
  }
  const content = details.flatMap((l) => wrap(l, rw));
  const room = Math.max(1, rh - 2);
  s.pageSize = room;
  s.offset = Math.min(s.offset, Math.max(0, content.length - room));
  const page =
    content.length > room ? "  " + (s.offset + 1) + "–" + (s.offset + room) + "/" + content.length : "";
  const info = box(
    (home && !expanded ? "Телеметрия" : "Инспектор") + page,
    content.slice(s.offset),
    right,
    rh,
    p,
    expanded,
  );
  const panel = box(title, main, left, lh, p, !expanded);
  if (d) {
    s.hits = [];
    const fields = d.fields.map((f, i) => f + " · " + (d.values[i] ?? ""));
    const body = [...d.description, ...fields].flatMap((l) => wrap(safe(l), Math.max(1, w - 4)));
    lines.push(...box(safe(d.title), body.slice(-Math.max(1, h - 2)), w, h, p, true));
  } else {
    if (!split && expanded) s.hits = s.hits.filter((hit) => hit.kind === "tab");
    if (split || stacked || expanded)
      s.hits.push({
        kind: "detail",
        x: split ? left + 2 : 1,
        y: top + (stacked ? lh : 0),
        width: right,
        height: rh,
      });
    if (split) lines.push(...panel.map((row, i) => row + " " + info[i]));
    else if (stacked) lines.push(...panel, ...info);
    else lines.push(...(expanded ? info : panel));
  }
  if (command) {
    const value = wrap(safe(prompt) + "▏", Math.max(1, w - 4));
    lines.push(...box(d ? "Команда" : "Поиск", [p(value.at(-1)!, ink.ice)], w, barHeight, p, true));
  }
  const shortcuts = command
    ? ["Enter далее", "Esc отмена", "Ctrl-C выход"]
    : [
        ...(swarm ? ["v Демо-сцена"] : []),
        "q выход",
        "j/k выбор",
        expanded ? "Esc назад" : "Enter детали",
        ...(s.demo
          ? ["←/→ страницы"]
          : ["/ фильтр", "a действие", "n запуск", "g область", "r сверить", "←/→ страницы"]),
      ];
  let help = "";
  for (const key of shortcuts) {
    const next = help ? help + "  ·  " + key : key;
    if (width(next) > w) break;
    help = next;
  }
  const reason = s.item?.short || s.item?.title || "";
  const warning =
    s.message ||
    s.doc?.sections.find((x) => x.error)?.error ||
    (!s.demo && width(reason) > lw - 6 && !expanded ? reason.length + " зн. · Enter читать полностью" : "");
  lines.push(warning ? p(safe(warning), ink.warn) : p(clip(help, w), ink.muted));
  let footer = p(clip(project, Math.max(6, Math.floor(w * 0.32))), ink.ice);
  const fields = [
    status,
    p(slots(s.telemetry), ink.cyan),
    s.demo ? p("ДЕМО", ink.warn) : "",
    !s.editable ? p("Только чтение", ink.warn) : "",
    kpi,
  ];
  for (const field of fields)
    if (field && width(footer) + width(field) + 3 <= w) footer += p(" │ ", ink.edge) + field;
  lines.push(footer);
  return lines
    .slice(0, height)
    .map((l) => pad(l, w))
    .join("\r\n");
}
