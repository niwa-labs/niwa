import { computeForecastPrefill, MAX_PROGRESS_DEPTH } from "@niwa-labs/surface/encoders";
import type { ProgressSummary, ProgressNode } from "@niwa-labs/surface";
import { clean, ink, spinner, pad, palette, type Paint } from "./style.ts";
import type { Telemetry, Metrics, Lane } from "./telemetry.ts";

export function pulse(samples: number[], w: number) {
  const values = samples.slice(-Math.max(1, w)),
    max = Math.max(1, ...values);
  let braille = "",
    bars = "";
  const dots = [0x40, 0x04, 0x02, 0x01];
  values.forEach((v, i) => {
    const y = Math.round((3 * v) / max),
      prev = Math.round((3 * (values[i - 1] ?? v)) / max);
    let cell = dots[y]! << 3;
    if (!y) cell = 0x80;
    for (let j = Math.min(y, prev); j <= Math.max(y, prev); j++) cell |= dots[j]!;
    braille += String.fromCharCode(0x2800 + cell);
    bars += v === 0 ? "·" : "▁▂▃▄▅▆▇█"[Math.ceil((8 * v) / max) - 1];
  });
  return { braille, bars };
}
export function gauge(ratio: number, w = 12) {
  const units = Math.floor(Math.min(1, Math.max(0, ratio)) * 8 * w);
  return ("█".repeat(Math.floor(units / 8)) + " ▏▎▍▌▋▊▉"[units % 8]!.trim()).padEnd(w, "░");
}
export function slots(t: Telemetry) {
  return t.summary ? `Слоты ${t.summary.activeFinite}/${t.summary.capFinite}` : "Слоты —";
}
export function pools(t: Telemetry, p: Paint, w: number) {
  const rows: string[] = [];
  const total = t.summary;
  if (total) {
    rows.push(
      p(slots(t), ink.ice, undefined, true) +
        "  " +
        (total.capFinite ? p(gauge(total.activeFinite / total.capFinite, Math.max(5, w - 18)), ink.sky) : ""),
    );
    rows.push(p("Очередь " + (total.queued ?? "—") + "  ·  Остывают " + total.coolingAccounts, ink.muted));
  }
  function lane(l: Lane, child = false) {
    const time = l.untilMs ? " " + Math.max(0, Math.ceil((l.untilMs - Date.now()) / 1000)) + "с" : "";
    const color = l.gate === "open" ? ink.ok : ink.warn;
    const bar = l.cap
      ? p(gauge(l.active / l.cap, Math.max(4, Math.min(14, w - 30))), child ? ink.cyan : ink.sky) + " "
      : "";
    rows.push(
      p((child ? "  └ " : "◈ ") + clean(l.id), child ? ink.muted : ink.text) +
        "  " +
        bar +
        l.active +
        "/" +
        (l.cap ?? "∞") +
        "  " +
        p(clean(l.gate) + time, color) +
        (l.queued ? "  +" + l.queued : ""),
    );
  }
  for (const pool of t.pools ?? []) {
    lane(pool);
    for (const l of pool.lanes ?? []) lane(l, true);
  }
  return rows;
}
function headline(
  v: Pick<Metrics, "unit" | "criticalSteps" | "totalWork" | "parallelism" | "toolCalls">,
  p: Paint,
) {
  const lower = v.unit === "lower-bound",
    sign = lower ? "≥" : "=";
  return p(
    "C" +
      sign +
      v.criticalSteps +
      " " +
      clean(v.unit) +
      " · W" +
      sign +
      v.totalWork +
      " · P=" +
      (lower || v.parallelism == null ? "—" : v.parallelism + "×"),
    ink.ice,
    undefined,
    true,
  );
}
function fact(done: number | undefined, total: number | undefined, p: Paint) {
  return done != null && total && total > 0
    ? p(gauge(done / total), done >= total ? ink.ok : ink.sky) + " " + done + "/" + total
    : "";
}
export function forecast(
  actual: number,
  estimate: number | undefined,
  done: boolean,
  p: Paint,
  unit = " calls",
) {
  const f = computeForecastPrefill({ actual, estimate, done });
  if (!f) return "";
  if (f.overrun)
    return p(
      "! " + actual + "/~" + estimate + " +" + (actual - f.estimate) + unit,
      ink.error,
      ink.selected,
      true,
    );
  const n = done ? 12 : Math.min(11, Math.floor(f.ratio * 12));
  return (
    p((done ? "█" : "▒").repeat(n) + "░".repeat(12 - n), done ? ink.ok : ink.cyan) +
    " ~" +
    actual +
    "/" +
    estimate +
    unit
  );
}
export function progressLines(v: ProgressSummary, p = palette(0), frame = 0) {
  const lines = [headline({ ...v, toolCalls: v.toolCalls ?? 0 }, p)];
  function metrics(m: ProgressNode | ProgressSummary, prefix: string) {
    const summary = "unit" in m;
    const done = summary ? !!m.total && (m.done ?? 0) >= m.total : m.state === "done";
    const source =
      m.estimateSource === "history" ? " · история" : m.estimateSource === "plan" ? " · план" : "";
    const bounded = fact(m.done, m.total, p);
    if (bounded) lines.push(prefix + bounded);
    const calls = forecast(m.toolCalls ?? 0, m.estimatedCalls, done, p);
    const rounds = summary ? (m.unit === "rounds" ? m.totalWork : undefined) : (m.rounds ?? 0);
    const forecastRounds =
      rounds == null
        ? m.estimatedRounds
          ? "~" + m.estimatedRounds + "r"
          : ""
        : forecast(rounds, m.estimatedRounds, done, p, "r");
    if (calls) lines.push(prefix + calls + source);
    else if (m.toolCalls != null)
      lines.push(prefix + p((done ? "✓" : spinner(frame)) + " " + m.toolCalls + " calls", ink.cyan));
    if (forecastRounds) lines.push(prefix + forecastRounds + source);
  }
  metrics(v, "");
  const b = v.bottleneck;
  if (b) lines.push(p("◆ Узкое место · " + clean(b.title + (b.owner ? " @" + b.owner : "")), ink.warn));
  function tree(nodes: readonly ProgressNode[], prefix: string, depth: number) {
    nodes.forEach((n, i) => {
      const last = i === nodes.length - 1,
        indent = prefix + (last ? "   " : "│  ");
      const meta = [
        n.title,
        n.state,
        n.rounds != null && !n.estimatedRounds ? n.rounds + "r" : "",
        n.activeTool,
        n.owner && "@" + n.owner,
      ];
      lines.push(
        p(
          prefix +
            (last ? "└─ " : "├─ ") +
            (n.critical ? "★ " : "") +
            clean(meta.filter(Boolean).join(" · ")),
          n.state === "done" ? ink.ok : n.critical ? ink.sky : ink.text,
        ),
      );
      metrics(n, indent);
      if (n.children && depth < MAX_PROGRESS_DEPTH) tree(n.children, indent, depth + 1);
    });
  }
  tree(v.tree, "", 1);
  return lines;
}
export function waterfall(m: Metrics, p: Paint, w: number) {
  const lines = [p("★ Критический путь", ink.violet), headline(m, p) + " · " + m.toolCalls + " calls"];
  const bounded = fact(m.acceptedNodes, m.requiredNodes, p);
  if (bounded) lines.push(bounded);
  if (m.bottlenecks?.length) lines.push(p("◆ Узкое место · " + clean(m.bottlenecks[0]!.title), ink.warn));
  const span = Math.max(1, m.criticalSteps, ...m.lanes.map((l) => l.earliestFinish));
  const label = Math.min(18, Math.floor(w / 3)),
    size = Math.max(1, w - label - 4);
  for (const l of m.lanes) {
    const start = Math.floor((l.earliestStart * size) / span);
    const length = Math.max(1, Math.ceil((l.earliestFinish * size) / span) - start);
    lines.push(
      p(
        (l.onCriticalPath ? "★ " : "  ") + pad(clean(l.title), label),
        l.onCriticalPath ? ink.ice : ink.muted,
      ) +
        " " +
        p("┄".repeat(start), ink.edge) +
        p(
          (l.state === "accepted" ? "█" : "━").repeat(length),
          l.state === "accepted" ? ink.ok : l.onCriticalPath ? ink.sky : ink.cyan,
        ),
    );
  }
  return lines;
}
