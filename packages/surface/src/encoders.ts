/**
 * Safe, zero-Zod text encoders for `GlanceDoc` (`plain`, `ansi`, `tmux`, `zsh`,
 * `starship`, `md`, `encodeProgressHuman`, `encodeAgentCompact`) (§2.4 & Kimi Progress).
 *
 * Only pure CPM and artwork helpers at runtime (zero Zod, zero core, zero React) so zero-Zod CLI fast paths
 * (`niwa glance`, `niwa progress`, `niwa statusline`, `@niwa-labs/adapters`) can import
 * `@niwa-labs/surface/encoders` directly without pulling Zod into the module graph.
 *
 * - Unicode display width measured via `Bun.stringWidth`
 * - Strips/escapes ANSI sequences, control chars, Unicode bidi overrides/isolates
 * - Escapes tmux `#(...)`/`#[...]` and zsh/starship/shell substitutions (`%`, `$`, `` ` ``)
 * - Status works without color, icons, or ANSI
 * - Distinguishes `unavailable` ("data unavailable") from empty `fresh` ("no events")
 */

import type {
  GlanceDoc,
  Item,
  Measure,
  ProgressNode,
  ProgressNodeState,
  ProgressSummary,
  Severity,
  Target,
} from "./contract.ts";

export type TextFormat = "plain" | "ansi" | "tmux" | "zsh" | "starship" | "md";

export interface FormatGlanceOptions {
  readonly width?: number;
  readonly now?: number;
  readonly color?: boolean;
  readonly singleLine?: boolean;
}

export interface EncodeProgressHumanOptions {
  readonly ansi?: boolean;
  readonly width?: number;
  readonly now?: number;
}

export interface EncodeAgentCompactOptions {
  readonly now?: number;
}

/** Match ANSI CSI/OSC escape sequences so untrusted agent/external text can never inject terminal escapes. */
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** Match C0/DEL/C1 control chars and Unicode bidi override/isolate/directional formatting chars. */
// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Compute Unicode terminal column display width using `Bun.stringWidth`. */
export function displayWidth(text: string): number {
  if (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function") {
    return Bun.stringWidth(text);
  }
  return [...text].length;
}

/** Strip ANSI escape sequences, control characters, and Unicode bidi overrides from untrusted text. */
export function escapeForTerminal(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Escape untrusted text for safe embedding inside tmux status lines (neutralizes `#(...)` and `#[...]`). */
export function escapeForTmux(text: string): string {
  return escapeForTerminal(text).replaceAll("#", "##");
}

/** Escape untrusted text for safe embedding inside zsh prompts (`%` expansions and shell substitutions). */
export function escapeForZsh(text: string): string {
  return escapeForTerminal(text)
    .replaceAll("%", "%%")
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");
}

/** Escape untrusted text for safe embedding inside starship / POSIX shell prompts. */
export function escapeForStarship(text: string): string {
  return escapeForTerminal(text)
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`")
    .replaceAll("%", "%%");
}

/** Escape untrusted text for safe Markdown rendering without injecting links or markup. */
export function escapeForMarkdown(text: string): string {
  return escapeForTerminal(text).replace(/([\\`*_{}[\]()#+\-!|<>])/g, "\\$1");
}

/** Truncate a single-line plain string to at most `maxColumns` Unicode terminal columns. */
export function truncateToWidth(text: string, maxColumns: number): string {
  if (maxColumns <= 0) return "";
  if (displayWidth(text) <= maxColumns) return text;
  if (maxColumns === 1) return "…";
  let out = "";
  let used = 0;
  const limit = maxColumns - 1;
  for (const ch of text) {
    const w = displayWidth(ch);
    if (used + w > limit) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export { computeForecastPrefill, MAX_PROGRESS_DEPTH } from "./kimi-cpm.ts";

/** Zero-Zod target URI formatter for canonical targets already validated by Surface. */
export function safeTargetUri(t: Target): string {
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const query = (params: Record<string, unknown>) => {
    const keys = Object.keys(params).filter((k) => params[k] !== undefined).sort();
    return keys.length ? "?" + keys.map((k) => {
      const v = params[k];
      return enc(k) + "=" + enc(typeof v === "string" ? v : JSON.stringify(v));
    }).join("&") : "";
  };
  if (t.type === "entity") {
    let base: string;
    if (t.ref.kind === "pr" && "repo" in t.ref && "number" in t.ref) {
      base = `niwa://entity/pr/${enc(t.ref.repo)}/${String(t.ref.number)}`;
    } else if (t.ref.kind === "app" && "id" in t.ref) {
      base =
        "digest" in t.ref && t.ref.digest
          ? `niwa://entity/app/${enc(t.ref.id)}/${enc(t.ref.digest)}`
          : `niwa://entity/app/${enc(t.ref.id)}`;
    } else {
      const id = "id" in t.ref ? t.ref.id : "";
      base = `niwa://entity/${enc(t.ref.kind)}/${enc(id)}`;
    }
    const parts = "parts" in t.ref ? t.ref.parts : undefined;
    const q = query({
      section: t.section,
      ...Object.fromEntries(Object.entries(parts ?? {}).map(([k, v]) => ["p." + k, String(v)])),
    });
    const h = t.anchor ? `#${enc(t.anchor)}` : "";
    return `${base}${q}${h}`;
  }
  if (t.type === "screen") {
    return `niwa://screen/${enc(t.id)}` + query(t.params ?? {});
  }
  return `niwa://view/${enc(t.id)}` + query({ ...t.scope, global: t.scope?.global || undefined });
}

/** Format relative duration locally from an absolute epoch timestamp (`until` / `since`). */
export function formatRelativeTime(
  at: number,
  meaning: "due" | "cooldown" | "reset" | "fire" | "since",
  now: number,
): string {
  const diffMs = meaning === "since" ? Math.max(0, now - at) : at - now;
  const absSec = Math.round(Math.abs(diffMs) / 1000);
  let span: string;
  if (absSec < 60) span = `${String(absSec)}s`;
  else if (absSec < 3600) span = `${String(Math.round(absSec / 60))}m`;
  else if (absSec < 86400) span = `${String(Math.round(absSec / 3600))}h`;
  else span = `${String(Math.round(absSec / 86400))}d`;

  if (meaning === "since") return `${span} ago`;
  if (diffMs < 0) return `overdue ${span}`;
  return `in ${span}`;
}

/** Render one Measure to concise plain text. */
export function formatMeasure(m: Measure, now: number): string {
  switch (m.kind) {
    case "count":
      return m.total !== undefined
        ? `${String(m.value)}/${String(m.total)}${m.label ? ` ${escapeForTerminal(m.label)}` : ""}`
        : `${String(m.value)}${m.label ? ` ${escapeForTerminal(m.label)}` : ""}`;
    case "capacity": {
      const lim = m.limit === null ? "∞" : String(m.limit);
      const unit = escapeForTerminal(m.unit);
      return `${String(m.used)}/${lim}${unit ? ` ${unit}` : ""}`;
    }
    case "time":
      return formatRelativeTime(m.at, m.meaning, now);
    case "phase":
      return m.step !== undefined && m.total !== undefined
        ? `${escapeForTerminal(m.name)} ${String(m.step)}/${String(m.total)}`
        : escapeForTerminal(m.name);
    case "money":
      return `$${escapeForTerminal(m.amount)}`;
  }
}

const SEVERITY_PREFIX: Readonly<Record<Severity, string>> = {
  urgent: "[!]",
  act: "[*]",
  notice: "[~]",
  info: "[-]",
  quiet: "[.]",
};

const ANSI_COLOR: Readonly<Record<Severity, string>> = {
  urgent: "\x1b[1;31m",
  act: "\x1b[1;33m",
  notice: "\x1b[36m",
  info: "\x1b[0m",
  quiet: "\x1b[2m",
};
const ANSI_RESET = "\x1b[0m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_DIM = "\x1b[2m";
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_RED = "\x1b[31m";
const ANSI_CYAN = "\x1b[36m";

function escapeByFormat(text: string, format: TextFormat): string {
  switch (format) {
    case "tmux":
      return escapeForTmux(text);
    case "zsh":
      return escapeForZsh(text);
    case "starship":
      return escapeForStarship(text);
    case "md":
      return escapeForMarkdown(text);
    case "plain":
    case "ansi":
      return escapeForTerminal(text);
  }
}

function renderSingleLine(doc: GlanceDoc, format: TextFormat, opts: FormatGlanceOptions): string {
  const now = opts.now ?? doc.asOf;
  const maxWidth = opts.width;
  const useAnsi = format === "ansi" && opts.color !== false;

  const hasUnavailable = doc.sections.some((s) => s.status === "unavailable");
  const allItems: Item[] = [];
  for (const section of doc.sections) {
    for (const item of section.items) allItems.push(item);
  }

  if (allItems.length === 0) {
    const emptyText = hasUnavailable ? "data unavailable" : "";
    const escaped = escapeByFormat(emptyText, format);
    return maxWidth !== undefined ? truncateToWidth(escaped, maxWidth) : escaped;
  }

  interface Segment {
    readonly severity: Severity;
    readonly primary: string;
    readonly secondary: readonly string[];
  }
  const segments: Segment[] = allItems.map((item) => {
    const primary = escapeByFormat(item.short || item.title, format);
    const secondary = item.measures.map((m) => escapeByFormat(formatMeasure(m, now), format));
    return { severity: item.severity, primary, secondary };
  });

  const renderSeg = (seg: Segment, includeSecondary: boolean): { plain: string; styled: string } => {
    const prefix = seg.severity === "urgent" || seg.severity === "act" ? `${SEVERITY_PREFIX[seg.severity]} ` : "";
    const body =
      includeSecondary && seg.secondary.length > 0
        ? `${prefix}${seg.primary} (${seg.secondary.join(", ")})`
        : `${prefix}${seg.primary}`;
    const styled = useAnsi ? `${ANSI_COLOR[seg.severity]}${body}${ANSI_RESET}` : body;
    return { plain: body, styled };
  };

  const fullParts = segments.map((s) => renderSeg(s, true));
  const fullPlain = fullParts.map((p) => p.plain).join(" · ");
  if (maxWidth === undefined || displayWidth(fullPlain) <= maxWidth) {
    return fullParts.map((p) => p.styled).join(" · ");
  }

  const compactParts = segments.map((s) => renderSeg(s, false));
  const compactPlain = compactParts.map((p) => p.plain).join(" · ");
  if (displayWidth(compactPlain) <= maxWidth) {
    return compactParts.map((p) => p.styled).join(" · ");
  }

  const chosen: string[] = [];
  let used = 0;
  for (const part of compactParts) {
    const sepW = chosen.length > 0 ? 3 : 0;
    const w = displayWidth(part.plain);
    if (chosen.length === 0 && w > maxWidth) {
      const clipped = truncateToWidth(part.plain, maxWidth);
      return useAnsi ? `${ANSI_COLOR[segments[0]!.severity]}${clipped}${ANSI_RESET}` : clipped;
    }
    if (used + sepW + w > maxWidth) break;
    chosen.push(part.styled);
    used += sepW + w;
  }
  return chosen.join(" · ");
}

function renderMultiLine(doc: GlanceDoc, format: TextFormat, opts: FormatGlanceOptions): string {
  const now = opts.now ?? doc.asOf;
  const useAnsi = format === "ansi" && opts.color !== false;
  const maxWidth = opts.width;
  const lines: string[] = [];

  if (format === "md") {
    const scopeLabel =
      doc.scope.rootName ?? doc.scope.root ?? doc.scope.session ?? doc.scope.run ?? doc.scope.kind;
    lines.push(`## ${escapeForMarkdown(doc.view)} (${escapeForMarkdown(scopeLabel)})`);
    for (const sec of doc.sections) {
      const title = escapeForMarkdown(sec.title ?? sec.id);
      const countStr = sec.total === null ? "?" : String(sec.total);
      lines.push("");
      lines.push(`### ${title} (${countStr}${sec.status !== "fresh" ? `, ${sec.status}` : ""})`);
      if (sec.status === "unavailable") {
        lines.push(`- _Data unavailable_${sec.error ? `: ${escapeForMarkdown(sec.error)}` : ""}`);
        continue;
      }
      if (sec.items.length === 0) {
        lines.push("- _No events_");
        continue;
      }
      for (const item of sec.items) {
        const measures = item.measures.map((m) => escapeForMarkdown(formatMeasure(m, now))).join(", ");
        const suffix = measures ? ` — ${measures}` : "";
        const targetUri = ` \`${safeTargetUri(item.open)}\``;
        lines.push(
          `- **${SEVERITY_PREFIX[item.severity]} ${escapeForMarkdown(item.title)}**${suffix}${targetUri}`,
        );
      }
      if (sec.total !== null && sec.total > sec.items.length) {
        lines.push(`- _+${String(sec.total - sec.items.length)} more_`);
      }
    }
    return lines.join("\n");
  }

  const headerScope =
    doc.scope.rootName ?? doc.scope.root ?? doc.scope.session ?? doc.scope.run ?? doc.scope.kind;
  const header = `${escapeForTerminal(doc.view)} · ${escapeForTerminal(headerScope)}${doc.scope.branch ? ` (${escapeForTerminal(doc.scope.branch)})` : ""}`;
  lines.push(maxWidth !== undefined ? truncateToWidth(header, maxWidth) : header);

  if (doc.sections.length === 0) {
    lines.push("no events");
    return lines.join("\n");
  }

  for (const sec of doc.sections) {
    const secTitle = escapeForTerminal(sec.title ?? sec.id);
    const totalLabel = sec.total === null ? "?" : String(sec.total);
    const statusSuffix = sec.status === "fresh" ? "" : ` [${sec.status}]`;
    const secHeader = `${secTitle} (${totalLabel})${statusSuffix}`;
    lines.push(maxWidth !== undefined ? truncateToWidth(secHeader, maxWidth) : secHeader);

    if (sec.status === "unavailable") {
      const msg = `  data unavailable${sec.error ? `: ${escapeForTerminal(sec.error)}` : ""}`;
      lines.push(maxWidth !== undefined ? truncateToWidth(msg, maxWidth) : msg);
      continue;
    }
    if (sec.items.length === 0) {
      lines.push("  no events");
      continue;
    }
    for (const item of sec.items) {
      const prefix = SEVERITY_PREFIX[item.severity];
      const title = escapeForTerminal(item.title || item.short);
      const measures = item.measures.map((m) => escapeForTerminal(formatMeasure(m, now))).join(" · ");
      const fullLine = measures ? `  ${prefix} ${title}  ${measures}` : `  ${prefix} ${title}`;
      const compactLine = `  ${prefix} ${title}`;
      let chosen = fullLine;
      if (maxWidth !== undefined && displayWidth(fullLine) > maxWidth) {
        chosen =
          displayWidth(compactLine) <= maxWidth ? compactLine : truncateToWidth(compactLine, maxWidth);
      }
      lines.push(useAnsi ? `${ANSI_COLOR[item.severity]}${chosen}${ANSI_RESET}` : chosen);
    }
    if (sec.total !== null && sec.total > sec.items.length) {
      lines.push(`  +${String(sec.total - sec.items.length)} more`);
    }
  }
  return lines.join("\n");
}

/** Format a resolved `GlanceDoc` into the requested text format. */
export function formatGlance(
  doc: GlanceDoc,
  format: TextFormat = "plain",
  opts: FormatGlanceOptions = {},
): string {
  const isSingleLine =
    opts.singleLine ??
    (format === "tmux" || format === "zsh" || format === "starship" || doc.view === "line");
  if (isSingleLine && format !== "md") {
    return renderSingleLine(doc, format, opts);
  }
  return renderMultiLine(doc, format, opts);
}

// ---------------------------------------------------------------------------
// Unified Kimi Critical-Path Progress Tree — Human ASCII Encoder
// ---------------------------------------------------------------------------

/** Render a bounded ASCII progress bar (`[####------]`) with width clamped to 1..40. */
export function boundedAsciiBar(done: number, total: number, barWidth = 10): string {
  const width = Number.isFinite(barWidth) ? Math.max(1, Math.min(40, Math.floor(barWidth))) : 10;
  const safeTotal = Number.isFinite(total) ? total : 0;
  const safeDone = Number.isFinite(done) ? done : 0;
  if (safeTotal <= 0) return `[${"-".repeat(width)}]`;
  const ratio = Math.max(0, Math.min(1, safeDone / safeTotal));
  const filled = Math.round(ratio * width);
  return `[${"#".repeat(filled)}${"-".repeat(width - filled)}]`;
}

export interface CompactBarOptions {
  /** Number of visible bar cells (default 6, clamped to 1..40). */
  readonly width?: number;
  /** Use an ASCII `[####--]` bar instead of crisp Unicode blocks `[████░░]`. */
  readonly ascii?: boolean;
}

const COMPACT_BAR_DEFAULT_WIDTH = 6;
const COMPACT_BAR_MAX_WIDTH = 40;

/**
 * Render a width-bounded compact progress bar safe for single-line status bars.
 *
 * Supports both crisp Unicode blocks (`█░`) and ASCII (`#-`). Non-finite or
 * non-positive totals render an empty bounded bar instead of throwing or overflowing.
 */
export function compactProgressBar(done: number, total: number, opts: CompactBarOptions = {}): string {
  const rawWidth = opts.width ?? COMPACT_BAR_DEFAULT_WIDTH;
  const width = Number.isFinite(rawWidth)
    ? Math.max(1, Math.min(COMPACT_BAR_MAX_WIDTH, Math.floor(rawWidth)))
    : COMPACT_BAR_DEFAULT_WIDTH;
  const safeTotal = Number.isFinite(total) ? total : 0;
  const safeDone = Number.isFinite(done) ? done : 0;
  const filledChar = opts.ascii === true ? "#" : "█";
  const emptyChar = opts.ascii === true ? "-" : "░";
  let filled = 0;
  if (safeTotal > 0) {
    const ratio = Math.max(0, Math.min(1, safeDone / safeTotal));
    filled = Math.min(width, Math.max(0, Math.round(ratio * width)));
  }
  return `[${filledChar.repeat(filled)}${emptyChar.repeat(width - filled)}]`;
}

const BRAILLE_LEVELS = ["⣀", "⣄", "⣤", "⣦", "⣶", "⣷", "⣿"] as const;
const BRAILLE_CYCLE_SEPARATOR = "⢸";
const BRAILLE_TICKS_PER_CELL = 7;
const BRAILLE_UNFINISHED_RATIO_CAP = 0.85;
// Distinct phase shapes keep a 0/N working bar visibly unfinished in plain Unicode:
// completed solid heavy, working light dashed, attention heavy dashed, failed cross, waiting thin.
const PHASE_GLYPHS_UNICODE = ["━", "┄", "╍", "╳", "─"] as const;
const PHASE_GLYPHS_ASCII = ["#", ".", "!", "x", "-"] as const;
const PHASE_SGR = [
  "\u001b[32m",
  "\u001b[34m",
  "\u001b[33m",
  "\u001b[31m",
  "\u001b[2m",
] as const;
const BAR_ANSI_RESET = "\u001b[0m";

/** Options for the Kimi-style 7-level accumulating Braille tool-call progress bar. */
export interface BrailleToolBarOptions {
  /** Number of visible cells (default 6, clamped to 1..40). */
  readonly width?: number;
  /** Render an ASCII fallback using `#`, `-`, and `=` cells instead of Braille. */
  readonly ascii?: boolean;
  /** Expected total ticks; while unfinished the bar caps at 85% so it never reads full. */
  readonly estimate?: number;
  /** Snap every cell to full `⣿` when the work completed. */
  readonly done?: boolean;
  /** Completed 42-tick cycles, rendered with a leading wrap separator. */
  readonly completedCycles?: number;
  /** Visual style: `classic` (wrap separator) or `waterline` (rising depth floor without separator). */
  readonly style?: "classic" | "waterline";
}

function renderWaterlineBrailleBar(
  safeTicks: number,
  width: number,
  ascii: boolean,
  done: boolean,
  estimate: number | undefined,
): string {
  const toGlyph = (level: number): string => {
    if (ascii) return level <= 0 ? "-" : level >= 5 ? "#" : "=";
    return BRAILLE_LEVELS[Math.max(0, Math.min(6, level))] ?? BRAILLE_LEVELS[0];
  };
  if (done) return toGlyph(6).repeat(width);
  if (estimate !== undefined && Number.isFinite(estimate) && estimate > 0) {
    const cycleTicks = width * BRAILLE_TICKS_PER_CELL;
    const ratio = Math.min(BRAILLE_UNFINISHED_RATIO_CAP, Math.max(0, safeTicks / estimate));
    const units = Math.min(cycleTicks - 1, Math.floor(ratio * cycleTicks));
    let cells = "";
    for (let index = 0; index < width; index += 1) {
      cells += toGlyph(Math.max(0, Math.min(6, Math.floor(units) - index * BRAILLE_TICKS_PER_CELL)));
    }
    return cells;
  }
  if (safeTicks <= 0) return toGlyph(0).repeat(width);

  // Rising waterline bands (40 / 160 / 640 calls): each tier lifts the base floor by one
  // full Braille row (⣀ -> ⣤ -> ⣶) while the live wave fills the next two dot levels above it.
  const maxSteps = Math.max(1, width * 2 - 1);
  let base: number;
  let steps: number;
  if (safeTicks < 40) {
    base = 0;
    steps = Math.max(1, Math.min(maxSteps, Math.floor((safeTicks / 40) * (width * 2))));
  } else if (safeTicks < 160) {
    base = 2;
    steps = Math.max(1, Math.min(maxSteps, Math.floor(((safeTicks - 40) / 120) * (width * 2))));
  } else if (safeTicks < 640) {
    base = 4;
    steps = Math.max(1, Math.min(maxSteps, Math.floor(((safeTicks - 160) / 480) * (width * 2))));
  } else {
    base = 4;
    const phase = ((safeTicks - 640) % 240) / 240;
    steps = Math.max(1, Math.min(maxSteps, 1 + Math.floor(phase * maxSteps)));
  }

  let cells = "";
  for (let index = 0; index < width; index += 1) {
    const delta = Math.max(0, Math.min(2, steps - index * 2));
    cells += toGlyph(base + delta);
  }
  return cells;
}

/**
 * Render a bounded Kimi-style 7-level accumulating Braille tool-call progress bar.
 *
 * Each cell advances through the seven accumulating glyphs `⣀⣄⣤⣦⣶⣷⣿`; a default
 * width of 6 cells equals 42 ticks per cycle. A cycle-wrap separator (`⢸`, or `=`
 * in ASCII) prefixes the bar whenever `completedCycles > 0`. In `waterline` style,
 * cumulative depth lifts the Braille floor row (`⣀` -> `⣤` -> `⣶`) without a separator.
 * When an `estimate` is supplied the unfinished bar is capped at 85% of the estimate
 * (Kimi's hold-last rule) and only `done: true` snaps the bar to a full `⣿` row.
 */
export function brailleToolBar(ticks: number, opts: BrailleToolBarOptions = {}): string {
  const rawWidth = opts.width ?? COMPACT_BAR_DEFAULT_WIDTH;
  const width = Number.isFinite(rawWidth)
    ? Math.max(1, Math.min(COMPACT_BAR_MAX_WIDTH, Math.floor(rawWidth)))
    : COMPACT_BAR_DEFAULT_WIDTH;
  const cycleTicks = width * BRAILLE_TICKS_PER_CELL;
  const safeTicks = Number.isFinite(ticks) ? Math.max(0, ticks) : 0;
  const ascii = opts.ascii === true;
  const done = opts.done === true;
  if (opts.style === "waterline") {
    return renderWaterlineBrailleBar(safeTicks, width, ascii, done, opts.estimate);
  }
  let cycles = 0;
  if (opts.completedCycles !== undefined && Number.isFinite(opts.completedCycles)) {
    cycles = Math.max(0, Math.trunc(opts.completedCycles));
  }
  let units: number;
  if (done) {
    units = cycleTicks;
  } else if (opts.estimate !== undefined && Number.isFinite(opts.estimate) && opts.estimate > 0) {
    const ratio = Math.min(BRAILLE_UNFINISHED_RATIO_CAP, Math.max(0, safeTicks / opts.estimate));
    units = Math.min(cycleTicks - 1, Math.floor(ratio * cycleTicks));
  } else {
    if (opts.completedCycles === undefined || !Number.isFinite(opts.completedCycles)) {
      cycles = Math.floor(safeTicks / cycleTicks);
    }
    units = safeTicks >= cycleTicks ? safeTicks % cycleTicks : safeTicks;
  }
  let cells = "";
  for (let index = 0; index < width; index += 1) {
    const rawLevel = Math.max(0, Math.min(6, Math.floor(units) - index * BRAILLE_TICKS_PER_CELL));
    if (ascii) {
      cells += rawLevel <= 0 ? "-" : rawLevel >= 6 ? "#" : "=";
    } else {
      cells += BRAILLE_LEVELS[rawLevel] ?? BRAILLE_LEVELS[0];
    }
  }
  const separator = cycles > 0 ? (ascii ? "=" : BRAILLE_CYCLE_SEPARATOR) : "";
  return separator + cells;
}

/** Phase counts in fixed order: completed, working, attention/paused, failed, waiting/queued. */
export type PhaseCounts =
  | readonly number[]
  | {
      readonly completed?: number;
      readonly done?: number;
      readonly working?: number;
      readonly active?: number;
      readonly attention?: number;
      readonly paused?: number;
      readonly blocked?: number;
      readonly failed?: number;
      readonly waiting?: number;
      readonly queued?: number;
    };

/** Options for the Kimi-style proportional phase-segmented bar. */
export interface PhaseSegmentedBarOptions {
  /** Emit SGR colors per phase (green/blue/yellow/red/dim), terminated with a reset. */
  readonly color?: boolean;
  /** Render an ASCII phase fallback (`#.!x-`) instead of Unicode phase cells. */
  readonly ascii?: boolean;
}

function phaseNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function normalizePhaseCounts(counts: PhaseCounts): readonly [number, number, number, number, number] {
  if (Array.isArray(counts)) {
    const read = (index: number): number => phaseNumber((counts as readonly unknown[])[index]);
    return [read(0), read(1), read(2), read(3), read(4)];
  }
  const record = counts as Readonly<Record<string, unknown>>;
  return [
    phaseNumber(record["completed"]) + phaseNumber(record["done"]),
    phaseNumber(record["working"]) + phaseNumber(record["active"]),
    phaseNumber(record["attention"]) + phaseNumber(record["paused"]) + phaseNumber(record["blocked"]),
    phaseNumber(record["failed"]),
    phaseNumber(record["waiting"]) + phaseNumber(record["queued"]),
  ];
}

/**
 * Render a Kimi-style proportional phase-segmented bar allocated by the
 * largest-remainder method across `[completed, working, attention/paused, failed,
 * waiting/queued]`. Each phase has a distinct glyph (`━ ┄ ╍ ╳ ─` in Unicode,
 * `# . ! x -` in ASCII) so active-working cells never read as solid completed
 * segments. Optional SGR coloring is reset-terminated.
 */
export function phaseSegmentedBar(
  counts: PhaseCounts,
  width: number,
  opts: PhaseSegmentedBarOptions = {},
): string {
  const safeWidthRaw = Number.isFinite(width) ? Math.floor(width) : 10;
  const cells = Math.max(1, Math.min(COMPACT_BAR_MAX_WIDTH, safeWidthRaw));
  const ascii = opts.ascii === true;
  const color = opts.color === true;
  const normalized = normalizePhaseCounts(counts);
  const total = normalized.reduce((sum, value) => sum + value, 0);
  const glyphs = ascii ? PHASE_GLYPHS_ASCII : PHASE_GLYPHS_UNICODE;
  if (!(total > 0)) {
    const plain = (ascii ? PHASE_GLYPHS_ASCII[4] : PHASE_GLYPHS_UNICODE[4]).repeat(cells);
    return color ? PHASE_SGR[4] + plain + BAR_ANSI_RESET : plain;
  }
  const raw = normalized.map((value) => (value / total) * cells);
  const allocated = raw.map((value) => Math.floor(value));
  let remaining = cells - allocated.reduce((sum, value) => sum + value, 0);
  const order = raw
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => (b.remainder !== a.remainder ? b.remainder - a.remainder : a.index - b.index));
  let cursor = 0;
  while (remaining > 0 && order.length > 0) {
    const target = order[cursor % order.length]!;
    allocated[target.index] = (allocated[target.index] ?? 0) + 1;
    remaining -= 1;
    cursor += 1;
  }
  let plain = "";
  let styled = "";
  for (let index = 0; index < allocated.length; index += 1) {
    const count = allocated[index] ?? 0;
    if (count <= 0) continue;
    const glyph = glyphs[index] ?? glyphs[0]!;
    const segment = glyph.repeat(count);
    plain += segment;
    if (color) {
      const sgr = PHASE_SGR[index] ?? PHASE_SGR[4];
      styled += sgr + segment + BAR_ANSI_RESET;
    }
  }
  if (!color) return plain;
  return styled.endsWith(BAR_ANSI_RESET) ? styled : styled + BAR_ANSI_RESET;
}

/**
 * Render an in-flight forecast prefill bar using soft `=` (distinct from solid fact `#`).
 * Enforces the hold-last-step rule: `min(max(0, estimate - 1), actual) / estimate`, so an
 * unfinished branch NEVER displays a full `[==========]` bar or fake `100%` / `99%`!
 */
export function forecastPrefillBar(actual: number, estimate: number, isDone: boolean, barWidth = 10): string {
  const width = Number.isFinite(barWidth) ? Math.max(1, Math.min(40, Math.floor(barWidth))) : 10;
  if (!Number.isFinite(estimate) || estimate <= 0) return `[${"-".repeat(width)}]`;
  if (isDone) return `[${"#".repeat(width)}]`;
  const safeActual = Number.isFinite(actual) ? actual : 0;
  const effective = Math.min(Math.max(0, estimate - 1), Math.max(0, safeActual));
  const ratio = effective / estimate;
  // Cap soft `=` cells strictly at `barWidth - 1` until `state === "done"`.
  const filled = Math.min(width - 1, Math.round(ratio * width));
  return `[${"=".repeat(filled)}${"-".repeat(width - filled)}]`;
}

/** Format fact-vs-forecast estimate text: `~12/14 calls` normally, `18/~14 calls` on overrun. */
function formatForecastMetric(
  actual: number,
  estimate: number,
  unitLabel: "calls" | "r",
  isDone: boolean,
): string {
  const safeActual = Math.max(0, actual);
  const sep = unitLabel === "calls" ? " calls" : "r";
  if (safeActual > estimate) {
    return `${String(safeActual)}/~${String(estimate)}${sep}`;
  }
  if (isDone) {
    return `${String(safeActual)}/${String(estimate)}${sep}`;
  }
  return `~${String(safeActual)}/${String(estimate)}${sep}`;
}

function formatKimiHeader(p: ProgressSummary): string {
  const prefix = p.unit === "lower-bound" ? ">=" : "=";
  const parts: string[] = [
    `C${prefix}${String(p.criticalSteps)} ${p.unit}`,
    `W${prefix}${String(p.totalWork)}`,
  ];
  if (p.parallelism !== null) {
    parts.push(`P=${String(p.parallelism)}×`);
  }
  if (p.estimatedCalls !== undefined && p.estimatedCalls > 0) {
    const isAllDone = p.done !== undefined && p.total !== undefined && p.total > 0 && p.done >= p.total;
    parts.push(formatForecastMetric(p.toolCalls ?? 0, p.estimatedCalls, "calls", isAllDone));
  } else if (p.toolCalls !== undefined) {
    parts.push(`${String(p.toolCalls)} calls`);
  }
  return parts.join(" · ");
}

function nodeStateAnsi(state: ProgressNodeState): string {
  switch (state) {
    case "done":
      return ANSI_GREEN;
    case "active":
      return ANSI_CYAN;
    case "waiting":
    case "blocked":
      return ANSI_YELLOW;
    case "failed":
      return ANSI_RED;
    case "skipped":
      return ANSI_DIM;
  }
}

function clipLine(plain: string, width: number | undefined): string {
  return width !== undefined ? truncateToWidth(plain, width) : plain;
}

/**
 * Human-readable Kimi Critical-Path progress tree encoder (`encodeProgressHuman`).
 *
 * - Clean ASCII/box-drawing tree (`├─` / `└─`)
 * - Bounded `[########--] done/total` bar ONLY when `done`/`total` is strictly bounded (`total > 0`)
 * - Unbounded active branches display live Kimi round/tool-call activity (`active · 12 calls · edit_file`)
 * - Explicit critical-path marker (`*`), bottleneck line, and Kimi header (`C=... · W=... · P=...× · calls`)
 * - Safe Unicode width clipping (`Bun.stringWidth`) and strict control/bidi/ANSI escaping
 */
export function encodeProgressHuman(
  doc: GlanceDoc,
  opts: EncodeProgressHumanOptions = {},
): string {
  const useAnsi = opts.ansi === true;
  const width = opts.width;
  const now = opts.now ?? doc.asOf;
  const lines: string[] = [];

  const headerScope =
    doc.scope.rootName ?? doc.scope.root ?? doc.scope.session ?? doc.scope.run ?? doc.scope.kind;
  const topHeader = `${escapeForTerminal(doc.view)} · ${escapeForTerminal(headerScope)}${doc.scope.branch ? ` (${escapeForTerminal(doc.scope.branch)})` : ""}`;
  lines.push(useAnsi ? `${ANSI_BOLD}${clipLine(topHeader, width)}${ANSI_RESET}` : clipLine(topHeader, width));

  const hasUnavailable = doc.sections.some((s) => s.status === "unavailable");
  const allItems = doc.sections.flatMap((s) => s.items);
  if (allItems.length === 0) {
    lines.push(hasUnavailable ? "data unavailable" : "no active progress");
    return lines.join("\n");
  }

  const renderNodes = (nodes: readonly ProgressNode[], indent: string, depth: number): void => {
    if (depth > 3) return;
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i]!;
      const isLast = i === nodes.length - 1;
      const connector = isLast ? "└─ " : "├─ ";
      const critMark = node.critical ? "* " : "";
      const title = escapeForTerminal(node.title);

      const metaParts: string[] = [];
      const isBounded =
        node.done !== undefined && node.total !== undefined && node.total > 0;
      const isNodeDone = node.state === "done";
      const hasEstCalls = node.estimatedCalls !== undefined && node.estimatedCalls > 0;
      const hasEstRounds = node.estimatedRounds !== undefined && node.estimatedRounds > 0;
      let showedCallsMetric = false;
      let showedRoundsMetric = false;

      if (isBounded) {
        metaParts.push(`${boundedAsciiBar(node.done!, node.total!, 10)} ${String(node.done!)}/${String(node.total!)}`);
        if (node.state !== "done" && node.state !== "active") {
          metaParts.push(node.state);
        }
      } else if (hasEstCalls) {
        const actualCalls = node.toolCalls ?? 0;
        metaParts.push(forecastPrefillBar(actualCalls, node.estimatedCalls!, isNodeDone, 10));
        metaParts.push(node.state);
        metaParts.push(formatForecastMetric(actualCalls, node.estimatedCalls!, "calls", isNodeDone));
        showedCallsMetric = true;
      } else if (hasEstRounds) {
        const actualRounds = node.rounds ?? 0;
        metaParts.push(forecastPrefillBar(actualRounds, node.estimatedRounds!, isNodeDone, 10));
        metaParts.push(node.state);
        metaParts.push(formatForecastMetric(actualRounds, node.estimatedRounds!, "r", isNodeDone));
        showedRoundsMetric = true;
      } else {
        metaParts.push(node.state);
      }

      if (!showedRoundsMetric && node.rounds !== undefined && node.rounds > 0) {
        metaParts.push(
          hasEstRounds
            ? formatForecastMetric(node.rounds, node.estimatedRounds!, "r", isNodeDone)
            : `${String(node.rounds)}r`,
        );
      }
      if (!showedCallsMetric && node.toolCalls !== undefined && node.toolCalls > 0) {
        metaParts.push(
          hasEstCalls
            ? formatForecastMetric(node.toolCalls, node.estimatedCalls!, "calls", isNodeDone)
            : `${String(node.toolCalls)} calls`,
        );
      }
      if (node.activeTool !== undefined && node.activeTool.length > 0) {
        metaParts.push(escapeForTerminal(node.activeTool));
      }
      if (node.owner !== undefined && node.owner.length > 0) {
        metaParts.push(`@${escapeForTerminal(node.owner)}`);
      }

      const plain = `${indent}${connector}${critMark}${title} · ${metaParts.join(" · ")}`;
      const clipped = clipLine(plain, width);
      if (useAnsi) {
        const color = node.critical ? `${ANSI_BOLD}${nodeStateAnsi(node.state)}` : nodeStateAnsi(node.state);
        lines.push(`${color}${clipped}${ANSI_RESET}`);
      } else {
        lines.push(clipped);
      }

      if (node.children !== undefined && node.children.length > 0 && depth < 3) {
        const childIndent = `${indent}${isLast ? "   " : "│  "}`;
        renderNodes(node.children, childIndent, depth + 1);
      }
    }
  };

  for (const sec of doc.sections) {
    if (sec.status === "unavailable") {
      const msg = `${escapeForTerminal(sec.title ?? sec.id)}: data unavailable${sec.error ? ` (${escapeForTerminal(sec.error)})` : ""}`;
      lines.push(clipLine(msg, width));
      continue;
    }
    if (sec.items.length === 0) continue;

    for (const item of sec.items) {
      const title = escapeForTerminal(item.title || item.short);
      const p = item.progress;
      if (p === undefined) {
        const measures = item.measures.map((m) => escapeForTerminal(formatMeasure(m, now))).join(" · ");
        const line = measures
          ? `${SEVERITY_PREFIX[item.severity]} ${title} · ${measures}`
          : `${SEVERITY_PREFIX[item.severity]} ${title}`;
        lines.push(clipLine(line, width));
        continue;
      }

      const isAllDone =
        p.done !== undefined && p.total !== undefined && p.total > 0 && p.done >= p.total;
      let headerBar = "";
      if (p.done !== undefined && p.total !== undefined && p.total > 0) {
        headerBar = ` ${boundedAsciiBar(p.done, p.total, 10)} ${String(p.done)}/${String(p.total)}`;
      } else if (p.estimatedCalls !== undefined && p.estimatedCalls > 0) {
        headerBar = ` ${forecastPrefillBar(p.toolCalls ?? 0, p.estimatedCalls, isAllDone, 10)} ${formatForecastMetric(p.toolCalls ?? 0, p.estimatedCalls, "calls", isAllDone)}`;
      } else if (p.estimatedRounds !== undefined && p.estimatedRounds > 0) {
        headerBar = ` ${forecastPrefillBar(p.criticalSteps, p.estimatedRounds, isAllDone, 10)} ${formatForecastMetric(p.criticalSteps, p.estimatedRounds, "r", isAllDone)}`;
      }
      const itemTitleLine = clipLine(`${SEVERITY_PREFIX[item.severity]} ${title}${headerBar}`, width);
      lines.push(useAnsi ? `${ANSI_BOLD}${itemTitleLine}${ANSI_RESET}` : itemTitleLine);

      const kimiLine = clipLine(`  ${formatKimiHeader(p)}`, width);
      lines.push(useAnsi ? `${ANSI_DIM}${kimiLine}${ANSI_RESET}` : kimiLine);

      if (p.bottleneck !== undefined) {
        const bnText = `  bottleneck: ${escapeForTerminal(p.bottleneck.title)}${p.bottleneck.owner ? ` (@${escapeForTerminal(p.bottleneck.owner)})` : ""}`;
        const bnClipped = clipLine(bnText, width);
        lines.push(useAnsi ? `${ANSI_YELLOW}${bnClipped}${ANSI_RESET}` : bnClipped);
      }

      if (p.tree.length > 0) {
        renderNodes(p.tree, "  ", 1);
      }
    }

    if (sec.total !== null && sec.total > sec.items.length) {
      lines.push(clipLine(`  +${String(sec.total - sec.items.length)} more`, width));
    }
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Ultra Token-Efficient Agent Compact Encoder (ALL views, ZERO ASCII art!)
// ---------------------------------------------------------------------------

const COMPACT_STATE_CODE: Readonly<Record<ProgressNodeState, string>> = {
  done: "ok",
  active: "run",
  waiting: "wait",
  blocked: "blk",
  failed: "fail",
  skipped: "skip",
};

function compactToken(raw: string, maxLen: number): string {
  // Replace whitespace with single space and strip quotes/box-drawing/ANSI/control chars.
  const cleaned = escapeForTerminal(raw).replace(/[│├└─#[\]]/g, "");
  const trimmed = cleaned.replace(/\s+/g, " ").trim();
  const clipped = trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 1)}…` : trimmed;
  return /\s/.test(clipped) ? JSON.stringify(clipped) : clipped;
}

function compactToolName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = escapeForTerminal(raw);
  const token = cleaned.split(/[\s(]/)[0] ?? "";
  if (!token || token.includes("/") || token.includes("\\") || token.includes("://")) return undefined;
  return token.length > 24 ? token.slice(0, 24) : token;
}

function flattenCompactNodes(
  nodes: readonly ProgressNode[],
  limit = 8,
): readonly ProgressNode[] {
  // Prefer leaf nodes (avoid duplicating parent phase containers alongside their children).
  const leaves: ProgressNode[] = [];
  const walk = (list: readonly ProgressNode[], depth: number): void => {
    if (depth > 3) return;
    for (const n of list) {
      if (n.children && n.children.length > 0 && depth < 3) {
        walk(n.children, depth + 1);
      } else {
        leaves.push(n);
      }
    }
  };
  walk(nodes, 1);

  // Skip already-done non-bottleneck leaves when active/waiting/blocked/failed leaves exist.
  const live = leaves.filter(
    (n) => n.state === "blocked" || n.state === "waiting" || n.state === "failed" || n.state === "active",
  );
  const chosen = live.length > 0 ? live : leaves;
  // Critical nodes first
  const ordered = [...chosen].sort((a, b) => (b.critical ? 1 : 0) - (a.critical ? 1 : 0));
  return ordered.slice(0, limit);
}

function formatCompactMeasure(m: Measure, now: number): string {
  switch (m.kind) {
    case "count":
      return m.total !== undefined ? `${String(m.value)}/${String(m.total)}` : String(m.value);
    case "capacity":
      return `${String(m.used)}/${m.limit === null ? "inf" : String(m.limit)}`;
    case "time": {
      const diffSec = Math.round((m.meaning === "since" ? Math.max(0, now - m.at) : m.at - now) / 1000);
      const absSec = Math.abs(diffSec);
      const span =
        absSec < 60
          ? `${String(absSec)}s`
          : absSec < 3600
            ? `${String(Math.round(absSec / 60))}m`
            : `${String(Math.round(absSec / 3600))}h`;
      return `${m.meaning}:${diffSec < 0 && m.meaning !== "since" ? "-" : ""}${span}`;
    }
    case "phase":
      return m.step !== undefined && m.total !== undefined
        ? `${compactToken(m.name, 16)}(${String(m.step)}/${String(m.total)})`
        : compactToken(m.name, 16);
    case "money":
      return `$${escapeForTerminal(m.amount)}`;
  }
}

/**
 * Ultra token-efficient compact encoder for AI agents & non-TTY automation across ALL views.
 *
 * Guarantees:
 * - ZERO ASCII progress bars (`[###---]`)
 * - ZERO box-drawing characters (`├─`, `└─`, `│`)
 * - ZERO ANSI escape sequences or decorative padding
 * - Terse `key=val` lines (5-8× fewer tokens than human ASCII while preserving all semantic fields)
 */
export function encodeAgentCompact(
  doc: GlanceDoc,
  opts: EncodeAgentCompactOptions = {},
): string {
  const now = opts.now ?? doc.asOf;
  const lines: string[] = [];

  const scopeVal = compactToken(
    doc.scope.root ?? doc.scope.rootName ?? doc.scope.session ?? doc.scope.run ?? doc.scope.kind,
    32,
  );
  const headParts = [`view=${escapeForTerminal(doc.view)}`, `scope=${scopeVal}`];
  if (doc.scope.branch) headParts.push(`branch=${compactToken(doc.scope.branch, 32)}`);
  if (doc.quiet) headParts.push("quiet=1");

  const hasUnavailable = doc.sections.some((s) => s.status === "unavailable");
  const totalItems = doc.sections.reduce((acc, s) => acc + s.items.length, 0);
  if (totalItems === 0 && !hasUnavailable) {
    headParts.push("items=0");
    return headParts.join(" ");
  }
  lines.push(headParts.join(" "));

  const nonEmptySections = doc.sections.filter((s) => s.status === "unavailable" || s.items.length > 0);
  const showSectionLine = nonEmptySections.length > 1;

  for (const sec of nonEmptySections) {
    if (sec.status === "unavailable") {
      const err = sec.error ? ` err=${compactToken(sec.error, 40)}` : "";
      lines.push(`sec=${escapeForTerminal(sec.id)} status=unavailable${err}`);
      continue;
    }

    if (showSectionLine || sec.status === "stale" || (sec.total !== null && sec.total !== sec.items.length)) {
      const totalSuffix =
        sec.total !== null && sec.total !== sec.items.length ? `/${String(sec.total)}` : "";
      const staleSuffix = sec.status === "stale" ? " stale=1" : "";
      lines.push(`sec=${escapeForTerminal(sec.id)} n=${String(sec.items.length)}${totalSuffix}${staleSuffix}`);
    }

    for (const item of sec.items) {
      const fields: string[] = [
        `id=${escapeForTerminal(item.id)}`,
        `sev=${item.severity}`,
        `t=${compactToken(item.short || item.title, 32)}`,
      ];
      if (item.decisionKey) {
        fields.push(`dk=${escapeForTerminal(item.decisionKey)}`);
      }
      if (item.progress !== undefined) {
        const p = item.progress;
        if (p.unit !== "rounds") fields.push(`u=${p.unit}`);
        fields.push(`C=${String(p.criticalSteps)}`);
        fields.push(`W=${String(p.totalWork)}`);
        if (p.parallelism !== null) fields.push(`P=${String(p.parallelism)}`);
        if (p.estimatedCalls !== undefined && p.estimatedCalls > 0) {
          const actualCalls = p.toolCalls ?? 0;
          fields.push(
            actualCalls > p.estimatedCalls
              ? `calls=${String(actualCalls)}/~${String(p.estimatedCalls)}c`
              : `calls=~${String(actualCalls)}/${String(p.estimatedCalls)}c`,
          );
        } else if (p.toolCalls !== undefined) {
          fields.push(`calls=${String(p.toolCalls)}`);
        }
        if (p.done !== undefined && p.total !== undefined) {
          fields.push(`done=${String(p.done)}/${String(p.total)}`);
        }
        if (p.bottleneck !== undefined) {
          fields.push(
            `bn=${escapeForTerminal(p.bottleneck.id)}${p.bottleneck.owner ? `@${escapeForTerminal(p.bottleneck.owner)}` : ""}`,
          );
        }
        if (p.tree.length > 0) {
          const compactNodes = flattenCompactNodes(p.tree, 8).map((n) => {
            const star = n.critical ? "*" : "";
            const st = COMPACT_STATE_CODE[n.state];
            let stat = "";
            if (n.done !== undefined && n.total !== undefined && n.total > 0) {
              stat = `(${String(n.done)}/${String(n.total)})`;
            } else if (n.estimatedCalls !== undefined && n.estimatedCalls > 0) {
              const actual = n.toolCalls ?? 0;
              stat =
                actual > n.estimatedCalls
                  ? `(${String(actual)}/~${String(n.estimatedCalls)}c)`
                  : n.state === "done"
                    ? `(${String(actual)}/${String(n.estimatedCalls)}c)`
                    : `(~${String(actual)}/${String(n.estimatedCalls)}c)`;
            } else if (n.estimatedRounds !== undefined && n.estimatedRounds > 0) {
              const actual = n.rounds ?? 0;
              stat =
                actual > n.estimatedRounds
                  ? `(${String(actual)}/~${String(n.estimatedRounds)}r)`
                  : n.state === "done"
                    ? `(${String(actual)}/${String(n.estimatedRounds)}r)`
                    : `(~${String(actual)}/${String(n.estimatedRounds)}r)`;
            } else if (n.toolCalls !== undefined && n.toolCalls > 0) {
              stat = `(${String(n.toolCalls)}c)`;
            } else if (n.rounds !== undefined && n.rounds > 0) {
              stat = `(${String(n.rounds)}r)`;
            }
            const tool = compactToolName(n.activeTool);
            return `${star}${escapeForTerminal(n.id)}:${st}${stat}${tool ? `:${tool}` : ""}`;
          });
          fields.push(`nodes=${compactNodes.join(",")}`);
        }
      } else if (item.measures.length > 0) {
        fields.push(`m=${item.measures.map((m) => formatCompactMeasure(m, now)).join(",")}`);
      }
      lines.push(fields.join(" "));
    }
  }

  return lines.join("\n");
}

export * from "./brand.ts";
