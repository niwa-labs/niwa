/**
 * shell.ts — zero-Zod Unicode display width, terminal/shell sanitization, measure formatting,
 * and plain / ANSI / tmux / zsh / starship / Markdown glance encoders.
 *
 * Security & terminal invariants (Astra §2.4 & §2.8):
 * - Control characters (C0, DEL, C1), ANSI escape injections, and Unicode bidi overrides/isolates
 *   are stripped from every untrusted string before rendering.
 * - tmux `#(...)` / `#[...]` / `#{...}` sequences are neutralized by doubling `#` -> `##`.
 * - zsh `%` prompt directives and shell command substitutions (`$(...)`, `` `...` ``) are escaped.
 * - Status indicators remain meaningful without color, icons, or ANSI sequences.
 * - Width truncation counts terminal display columns (`Bun.stringWidth`) and drops secondary
 *   measures and lower-priority items before truncating high-priority text.
 */

import { niwaFrame, niwaSymbol } from "@niwa-labs/surface/encoders";
import type { GlanceDoc, Item, Measure, ProgressSummary, SectionDoc, Severity } from "@niwa-labs/surface/contract";

export type CallerMode = "agent" | "human";

/** Environment markers that identify an automated agent or CI caller (zero-Zod). */
export const AGENT_ENV_MARKERS = [
  "NIWA_ACTOR",
  "NIWA_SESSION_ID",
  "NIWA_SESSION_MARK",
  "NIWA_TOKEN",
  "NIWA_ID",
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "OPENCODE",
  "ANTIGRAVITY_CONVERSATION_ID",
  "AGY_SESSION_ID",
  "AGENT",
  "CI",
] as const;

/**
 * Zero-Zod caller-mode auto-detection (`"agent"` vs `"human"`).
 *
 * Returns `"agent"` whenever stdout is non-TTY OR any known agent/CI environment marker is active,
 * and `"human"` on a clean interactive TTY — unless explicitly overridden by `--agent` / `--human`.
 */
export function detectCallerMode(
  env: Readonly<Record<string, string | undefined>>,
  isTTY: boolean,
  override?: { readonly agent?: boolean; readonly human?: boolean },
): CallerMode {
  if (override?.agent === true) return "agent";
  if (override?.human === true) return "human";
  if (!isTTY) return "agent";
  for (const key of AGENT_ENV_MARKERS) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed !== "0" && trimmed.toLowerCase() !== "false") {
      return "agent";
    }
  }
  return "human";
}

/** Format a compact, single-line Kimi progress pill (bounded `done/total`, forecast `~12/14c` / overrun `18/~14c`, or `C=... P=...×`). */
export function formatCompactProgressPill(progress: ProgressSummary): string {
  const prefix = progress.unit === "lower-bound" ? ">=" : "=";
  const parts: string[] = [];
  if (progress.done !== undefined && progress.total !== undefined && progress.total > 0) {
    parts.push(`${String(progress.done)}/${String(progress.total)}`);
    if (progress.criticalSteps > 0) {
      parts.push(`C${prefix}${String(progress.criticalSteps)}`);
    }
    if (progress.parallelism !== null && progress.parallelism > 1) {
      parts.push(`P=${String(progress.parallelism)}×`);
    }
  } else {
    parts.push(`C${prefix}${String(progress.criticalSteps)}`);
    if (progress.parallelism !== null) {
      parts.push(`P=${String(progress.parallelism)}×`);
    }
    if (progress.estimatedCalls !== undefined && progress.estimatedCalls > 0) {
      const actual = progress.toolCalls ?? 0;
      parts.push(
        actual > progress.estimatedCalls
          ? `${String(actual)}/~${String(progress.estimatedCalls)}c`
          : `~${String(actual)}/${String(progress.estimatedCalls)}c`,
      );
    } else if (progress.estimatedRounds !== undefined && progress.estimatedRounds > 0) {
      const actual = progress.criticalSteps;
      parts.push(
        actual > progress.estimatedRounds
          ? `${String(actual)}/~${String(progress.estimatedRounds)}r`
          : `~${String(actual)}/${String(progress.estimatedRounds)}r`,
      );
    } else if (progress.toolCalls !== undefined && progress.toolCalls > 0) {
      parts.push(`${String(progress.toolCalls)}c`);
    }
  }
  return parts.join(" ");
}

export type GlanceTextFormat = "plain" | "ansi" | "json" | "md" | "tmux" | "zsh" | "starship";

export type SingleLineFormat = "plain" | "ansi" | "tmux" | "zsh" | "starship";

/** Severity ordering matching `SEVERITY_RANK` without importing runtime Zod modules. */
const SEVERITY_ORDER: Readonly<Record<Severity, number>> = {
  quiet: 0,
  info: 1,
  notice: 2,
  act: 3,
  urgent: 4,
};

/** ANSI SGR reset / styles (only emitted when format === "ansi" and color !== false). */
const ANSI_RESET = "\x1b[0m";
const ANSI_DIM = "\x1b[2m";
const ANSI_BOLD = "\x1b[1m";
const ANSI_RED_BOLD = "\x1b[1;31m";
const ANSI_YELLOW_BOLD = "\x1b[1;33m";
const ANSI_CYAN = "\x1b[36m";
const ANSI_BLUE = "\x1b[34m";

// Strip ANSI CSI/OSC sequences if any slipped into untrusted text.
// eslint-disable-next-line no-control-regex
const ANSI_SEQ_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

// C0 controls, DEL, C1 controls, and Unicode bidirectional control characters.
// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Strip ANSI sequences, control chars, newlines, and Unicode bidi overrides. */
export function escapeForTerminal(text: string): string {
  return text
    .replace(ANSI_SEQ_RE, "")
    .replace(CONTROL_AND_BIDI_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Escape untrusted text for tmux status lines (`#` doubled neutralizes `#(...)`, `#[...]`, `#{...}`). */
export function escapeForTmux(text: string): string {
  return escapeForTerminal(text).replaceAll("#", "##");
}

/** Escape untrusted text for zsh prompts (`%` doubled, `$` and backticks escaped to block substitutions). */
export function escapeForZsh(text: string): string {
  return escapeForTerminal(text)
    .replaceAll("\\", "\\\\")
    .replaceAll("%", "%%")
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");
}

/** Escape untrusted text for starship custom command output (single-line, no shell/control/bidi injection). */
export function escapeForStarship(text: string): string {
  return escapeForTerminal(text)
    .replaceAll("$", "\\$")
    .replaceAll("`", "\\`");
}

/** Escape text for a specific target format. */
export function escapeForFormat(text: string, format: SingleLineFormat): string {
  switch (format) {
    case "tmux":
      return escapeForTmux(text);
    case "zsh":
      return escapeForZsh(text);
    case "starship":
      return escapeForStarship(text);
    case "plain":
    case "ansi":
      return escapeForTerminal(text);
  }
}

/** Measure visible terminal display columns (excluding ANSI escapes when present). */
export function displayWidth(text: string): number {
  const plain = text.replace(ANSI_SEQ_RE, "");
  if (typeof Bun !== "undefined" && typeof Bun.stringWidth === "function") {
    return Bun.stringWidth(plain);
  }
  return [...plain].length;
}

/** Truncate plain text cleanly to at most `maxColumns` terminal columns. */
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

/** Validate an absolute HTTP(S) URL with no control chars or embedded credentials for OSC-8 hyperlinks. */
export function safeOscUrl(url: string | undefined): string | undefined {
  if (typeof url !== "string" || url.length === 0 || url.length > 8_192) return undefined;
  if (CONTROL_AND_BIDI_RE.test(url)) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username !== "" || parsed.password !== "") return undefined;
    if (parsed.hostname.length === 0) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

/** Wrap text in an OSC-8 terminal hyperlink only when `url` is a validated safe HTTP(S) URL. */
export function osc8Link(text: string, url: string | undefined): string {
  const safe = safeOscUrl(url);
  if (safe === undefined) return text;
  return `\x1b]8;;${safe}\x07${text}\x1b]8;;\x07`;
}

/** Format a local relative duration from an absolute epoch ms timestamp. */
export function formatRelativeDuration(
  at: number,
  now: number,
  meaning: Extract<Measure, { kind: "time" }>["meaning"],
): string {
  const diffSec = Math.round((at - now) / 1000);
  const absSec = Math.abs(diffSec);
  const human = formatAbsSeconds(absSec);
  if (meaning === "since") {
    return `${formatAbsSeconds(Math.max(0, Math.round((now - at) / 1000)))} ago`;
  }
  if (meaning === "due") {
    return diffSec < 0 ? `overdue ${human}` : `in ${human}`;
  }
  if (meaning === "cooldown" || meaning === "reset") {
    return diffSec <= 0 ? "ready" : `${meaning} ${human}`;
  }
  return diffSec <= 0 ? "now" : `in ${human}`;
}

function formatAbsSeconds(seconds: number): string {
  if (seconds < 60) return `${String(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${String(mins)}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${String(hours)}h${String(remMins)}m` : `${String(hours)}h`;
  const days = Math.floor(hours / 24);
  return `${String(days)}d`;
}

/** Format a single semantic `Measure` compactly, distinguishing infinite (`null`), zero, and finite limits. */
export function formatMeasure(measure: Measure, now: number = Date.now()): string {
  switch (measure.kind) {
    case "count": {
      const base = measure.total !== undefined ? `${String(measure.value)}/${String(measure.total)}` : String(measure.value);
      return measure.label ? `${escapeForTerminal(measure.label)} ${base}` : base;
    }
    case "capacity": {
      const limitStr = measure.limit === null ? "∞" : String(measure.limit);
      const unit = escapeForTerminal(measure.unit);
      const base = unit ? `${String(measure.used)}/${limitStr} ${unit}` : `${String(measure.used)}/${limitStr}`;
      return measure.label ? `${escapeForTerminal(measure.label)} ${base}` : base;
    }
    case "time": {
      const rel = formatRelativeDuration(measure.at, now, measure.meaning);
      return measure.label ? `${escapeForTerminal(measure.label)} ${rel}` : rel;
    }
    case "phase": {
      const name = escapeForTerminal(measure.name);
      if (measure.step !== undefined && measure.total !== undefined) {
        return `${name} ${String(measure.step)}/${String(measure.total)}`;
      }
      return name;
    }
    case "money": {
      const amt = escapeForTerminal(measure.amount);
      const base = amt.startsWith("$") ? amt : `$${amt}`;
      return measure.label ? `${escapeForTerminal(measure.label)} ${base}` : base;
    }
  }
}

/** Plain-text severity marker that works without ANSI color or icon fonts. */
export function severityTag(severity: Severity): string {
  switch (severity) {
    case "urgent":
      return "[!]";
    case "act":
      return "[*]";
    case "notice":
      return "[~]";
    case "info":
    case "quiet":
      return "";
  }
}

function colorize(text: string, severity: Severity, useAnsi: boolean): string {
  if (!useAnsi) return text;
  switch (severity) {
    case "urgent":
      return `${ANSI_RED_BOLD}${text}${ANSI_RESET}`;
    case "act":
      return `${ANSI_YELLOW_BOLD}${text}${ANSI_RESET}`;
    case "notice":
      return `${ANSI_CYAN}${text}${ANSI_RESET}`;
    case "info":
      return text;
    case "quiet":
      return `${ANSI_DIM}${text}${ANSI_RESET}`;
  }
}

interface CandidateSegment {
  readonly plainText: string;
  readonly styledText: string;
  readonly secondaryPlain?: string;
  readonly secondaryStyled?: string;
  readonly severity: Severity;
  readonly priority: number;
}

function collectOrderedItems(doc: GlanceDoc): Item[] {
  const items: Item[] = [];
  for (const section of doc.sections) {
    for (const item of section.items) {
      items.push(item);
    }
  }
  return items;
}

export interface SingleLineOptions {
  readonly format?: SingleLineFormat;
  readonly width?: number;
  readonly color?: boolean;
  readonly now?: number;
  readonly ambientSuffix?: readonly string[];
  readonly maxItems?: number;
  readonly includeScope?: boolean;
}

/**
 * Render a `GlanceDoc` into a single width-aware status line.
 *
 * Drops secondary measures first, then lower-priority items, and only truncates text as a last
 * resort so the most urgent signal always fits in narrow terminals.
 */
export function formatGlanceSingleLine(doc: GlanceDoc, opts: SingleLineOptions = {}): string {
  const format: SingleLineFormat = opts.format ?? "plain";
  const useAnsi = format === "ansi" && opts.color !== false;
  const now = opts.now ?? Date.now();
  const maxWidth = opts.width;
  const maxItems = opts.maxItems ?? 4;
  const sepPlain = " · ";
  const sepStyled = useAnsi ? `${ANSI_DIM}${sepPlain}${ANSI_RESET}` : sepPlain;

  const segments: CandidateSegment[] = [];

  if (useAnsi) {
    const symbol = doc.sections.some((section) => section.status === "stale")
      ? niwaFrame(Math.floor(now / 280)) : niwaSymbol;
    segments.push({ plainText: symbol, styledText: ANSI_BLUE + symbol + ANSI_RESET, severity: "quiet", priority: 0 });
  }

  // Optional compact project/branch scope prefix when in project scope.
  if (opts.includeScope !== false && doc.scope.kind === "project" && doc.scope.rootName) {
    const scopeRaw = doc.scope.branch ? `${doc.scope.rootName}/${doc.scope.branch}` : doc.scope.rootName;
    const scopeEsc = escapeForFormat(scopeRaw, format);
    if (scopeEsc.length > 0) {
      segments.push({
        plainText: scopeEsc,
        styledText: useAnsi ? `${ANSI_BLUE}${scopeEsc}${ANSI_RESET}` : scopeEsc,
        severity: "info",
        priority: 2,
      });
    }
  }

  // Unavailable sections are explicitly distinguished from empty data.
  const unavailableCount = doc.sections.filter((s) => s.status === "unavailable").length;
  const staleCount = doc.sections.filter((s) => s.status === "stale").length;
  const items = collectOrderedItems(doc).slice(0, maxItems);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const tag = severityTag(item.severity);
    const label = escapeForFormat(item.short || item.title, format);
    const primaryPlain = tag ? `${tag} ${label}` : label;
    const primaryStyled = colorize(primaryPlain, item.severity, useAnsi);

    const firstMeasure =
      item.measures[0] !== undefined
        ? escapeForFormat(formatMeasure(item.measures[0], now), format)
        : item.progress !== undefined
          ? escapeForFormat(formatCompactProgressPill(item.progress), format)
          : undefined;
    const secondaryPlain = firstMeasure && firstMeasure.length > 0 ? `(${firstMeasure})` : undefined;
    const secondaryStyled = secondaryPlain
      ? useAnsi
        ? `${ANSI_DIM}${secondaryPlain}${ANSI_RESET}`
        : secondaryPlain
      : undefined;

    segments.push({
      plainText: primaryPlain,
      styledText: primaryStyled,
      ...(secondaryPlain === undefined ? {} : { secondaryPlain, secondaryStyled }),
      severity: item.severity,
      priority: 10 + SEVERITY_ORDER[item.severity] * 10 - i,
    });
  }

  if (items.length === 0) {
    if (unavailableCount > 0) {
      const text = escapeForFormat("niwa: unavailable", format);
      segments.push({
        plainText: text,
        styledText: useAnsi ? `${ANSI_YELLOW_BOLD}${text}${ANSI_RESET}` : text,
        severity: "notice",
        priority: 5,
      });
    } else if (doc.scope.kind === "empty" && doc.scope.reason) {
      const text = escapeForFormat(`niwa: ${doc.scope.reason}`, format);
      segments.push({
        plainText: text,
        styledText: useAnsi ? `${ANSI_DIM}${text}${ANSI_RESET}` : text,
        severity: "quiet",
        priority: 3,
      });
    } else if (staleCount > 0) {
      const text = escapeForFormat("niwa: stale", format);
      segments.push({
        plainText: text,
        styledText: useAnsi ? `${ANSI_DIM}${text}${ANSI_RESET}` : text,
        severity: "quiet",
        priority: 3,
      });
    } else {
      const text = escapeForFormat("niwa: quiet", format);
      segments.push({
        plainText: text,
        styledText: useAnsi ? `${ANSI_DIM}${text}${ANSI_RESET}` : text,
        severity: "quiet",
        priority: 1,
      });
    }
  } else if (staleCount > 0) {
    const staleText = escapeForFormat("stale", format);
    segments.push({
      plainText: staleText,
      styledText: useAnsi ? `${ANSI_DIM}${staleText}${ANSI_RESET}` : staleText,
      severity: "quiet",
      priority: 1,
    });
  }

  for (const suffixRaw of opts.ambientSuffix ?? []) {
    const suffix = escapeForFormat(suffixRaw, format);
    if (suffix.length === 0) continue;
    segments.push({
      plainText: suffix,
      styledText: useAnsi ? `${ANSI_DIM}${suffix}${ANSI_RESET}` : suffix,
      severity: "quiet",
      priority: 4,
    });
  }

  if (segments.length === 0) return "";

  const renderSegments = (list: readonly CandidateSegment[], withSecondary: boolean): { plain: string; styled: string } => {
    const plains: string[] = [];
    const styleds: string[] = [];
    for (const seg of list) {
      if (withSecondary && seg.secondaryPlain !== undefined) {
        plains.push(`${seg.plainText} ${seg.secondaryPlain}`);
        styleds.push(`${seg.styledText} ${seg.secondaryStyled ?? seg.secondaryPlain}`);
      } else {
        plains.push(seg.plainText);
        styleds.push(seg.styledText);
      }
    }
    return { plain: plains.join(sepPlain), styled: styleds.join(sepStyled) };
  };

  // 1. Try full line with secondary measures.
  const full = renderSegments(segments, true);
  if (maxWidth === undefined || displayWidth(full.plain) <= maxWidth) {
    return useAnsi ? full.styled : full.plain;
  }

  // 2. Drop secondary measures first.
  const compact = renderSegments(segments, false);
  if (displayWidth(compact.plain) <= maxWidth) {
    return useAnsi ? compact.styled : compact.plain;
  }

  // 3. Drop lowest-priority segments until the line fits, keeping at least the highest-priority one.
  const kept = [...segments];
  while (kept.length > 1) {
    let lowestIdx = 0;
    for (let i = 1; i < kept.length; i += 1) {
      if (kept[i]!.priority < kept[lowestIdx]!.priority) lowestIdx = i;
    }
    kept.splice(lowestIdx, 1);
    const attempt = renderSegments(kept, false);
    if (displayWidth(attempt.plain) <= maxWidth) {
      return useAnsi ? attempt.styled : attempt.plain;
    }
  }

  // 4. Last resort: truncate the single most important segment cleanly to column width.
  const only = kept[0]!;
  const truncated = truncateToWidth(only.plainText, maxWidth);
  return colorize(truncated, only.severity, useAnsi);
}

export interface MultiLineOptions {
  readonly width?: number;
  readonly color?: boolean;
  readonly now?: number;
  readonly oscLinks?: boolean;
  readonly webOrigin?: string;
}

function formatScopeHeader(doc: GlanceDoc): string {
  if (doc.scope.kind === "project") {
    const name = doc.scope.rootName ?? doc.scope.root ?? "project";
    return doc.scope.branch ? `${name} / ${doc.scope.branch}` : name;
  }
  if (doc.scope.kind === "session") return `session ${doc.scope.session ?? ""}`.trim();
  if (doc.scope.kind === "run") return `run ${doc.scope.run ?? ""}`.trim();
  if (doc.scope.kind === "empty") return doc.scope.reason ? `empty (${doc.scope.reason})` : "empty";
  return "global";
}

function formatTargetLink(item: Item, webOrigin: string | undefined): string | undefined {
  if (!webOrigin) return undefined;
  const safeBase = safeOscUrl(webOrigin);
  if (!safeBase) return undefined;
  const encoded = encodeURIComponent(formatTargetSimple(item.open));
  return `${safeBase.replace(/\/+$/, "")}/?target=${encoded}`;
}

/** Lightweight canonical `niwa://` serializer for `Item.open` / `SectionDoc.more` without Zod. */
export function formatTargetSimple(t: Item["open"]): string {
  if (t.type === "entity") {
    const ref = t.ref;
    let base: string;
    if (ref.kind === "pr" && "repo" in ref && "number" in ref) {
      base = `niwa://entity/pr/${encodeURIComponent(String(ref.repo))}/${String(ref.number)}`;
    } else if (ref.kind === "app" && "id" in ref) {
      base =
        "digest" in ref && typeof ref.digest === "string"
          ? `niwa://entity/app/${encodeURIComponent(String(ref.id))}/${encodeURIComponent(ref.digest)}`
          : `niwa://entity/app/${encodeURIComponent(String(ref.id))}`;
    } else {
      base = `niwa://entity/${encodeURIComponent(ref.kind)}/${encodeURIComponent(String((ref as { id: string }).id))}`;
    }
    const query = t.section ? `?section=${encodeURIComponent(t.section)}` : "";
    const hash = t.anchor ? `#${encodeURIComponent(t.anchor)}` : "";
    return `${base}${query}${hash}`;
  }
  if (t.type === "screen") {
    const entries = Object.entries(t.params ?? {}).filter(([, v]) => v !== undefined);
    const query =
      entries.length === 0
        ? ""
        : `?${entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(typeof v === "string" ? v : JSON.stringify(v))}`).join("&")}`;
    return `niwa://screen/${encodeURIComponent(t.id)}${query}`;
  }
  return `niwa://view/${encodeURIComponent(t.id)}`;
}

function formatSectionLines(
  section: SectionDoc,
  useAnsi: boolean,
  now: number,
  width: number | undefined,
  oscLinks: boolean,
  webOrigin: string | undefined,
): string[] {
  const lines: string[] = [];
  const heading = escapeForTerminal(section.title ?? section.id);
  const metaParts: string[] = [];
  if (section.total !== null) metaParts.push(String(section.total));
  if (section.status === "stale") {
    const age = section.observedAt !== undefined ? ` ${formatAbsSeconds(Math.max(0, Math.round((now - section.observedAt) / 1000)))} old` : "";
    metaParts.push(`stale${age}`);
  } else if (section.status === "unavailable") {
    metaParts.push("unavailable");
  }
  const meta = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  lines.push(useAnsi ? `${ANSI_BOLD}${heading}${ANSI_RESET}${ANSI_DIM}${meta}${ANSI_RESET}` : `${heading}${meta}`);

  if (section.status === "unavailable" && section.items.length === 0) {
    const reason = section.error ? escapeForTerminal(section.error) : "data unavailable";
    lines.push(useAnsi ? `  ${ANSI_YELLOW_BOLD}${reason}${ANSI_RESET}` : `  ${reason}`);
    return lines;
  }

  if (section.items.length === 0) {
    lines.push(useAnsi ? `  ${ANSI_DIM}no events${ANSI_RESET}` : "  no events");
    return lines;
  }

  for (const item of section.items) {
    const tag = severityTag(item.severity);
    const title = escapeForTerminal(item.title || item.short);
    const measures = item.measures.map((m) => escapeForTerminal(formatMeasure(m, now))).filter(Boolean).join(" · ");
    const prefix = tag ? `${tag} ` : "· ";
    const plainBody = measures ? `${prefix}${title}  ${measures}` : `${prefix}${title}`;
    const fitted = width !== undefined ? truncateToWidth(plainBody, Math.max(12, width - 2)) : plainBody;
    const styled = colorize(fitted, item.severity, useAnsi);
    const linked = oscLinks ? osc8Link(styled, formatTargetLink(item, webOrigin)) : styled;
    lines.push(`  ${linked}`);
  }

  if (section.total !== null && section.total > section.items.length) {
    const more = `+${String(section.total - section.items.length)} more`;
    lines.push(useAnsi ? `  ${ANSI_DIM}${more}${ANSI_RESET}` : `  ${more}`);
  }
  return lines;
}

/** Format a resolved `GlanceDoc` into any supported CLI/surface output format. */
export function formatGlanceDocument(
  doc: GlanceDoc,
  format: GlanceTextFormat = "plain",
  opts: MultiLineOptions = {},
): string {
  const now = opts.now ?? Date.now();
  if (format === "json") {
    return JSON.stringify(doc);
  }
  if (format === "tmux" || format === "zsh" || format === "starship") {
    return formatGlanceSingleLine(doc, { format, width: opts.width, now, color: false });
  }
  if (format === "md") {
    const lines: string[] = [
      `# Niwa · ${escapeForTerminal(doc.view)} (${escapeForTerminal(formatScopeHeader(doc))})`,
      "",
    ];
    if (doc.sections.length === 0) {
      lines.push("_No events._");
      return lines.join("\n");
    }
    for (const section of doc.sections) {
      const heading = escapeForTerminal(section.title ?? section.id);
      const count = section.total !== null ? ` (${String(section.total)})` : "";
      const state = section.status !== "fresh" ? ` [${section.status}]` : "";
      lines.push(`## ${heading}${count}${state}`);
      if (section.items.length === 0) {
        lines.push(section.status === "unavailable" ? "- _Data unavailable._" : "- _No events._");
      } else {
        for (const item of section.items) {
          const tag = severityTag(item.severity);
          const measures = item.measures.map((m) => escapeForTerminal(formatMeasure(m, now))).filter(Boolean).join(" · ");
          const targetUri = formatTargetSimple(item.open);
          const suffix = measures ? ` — ${measures}` : "";
          lines.push(`- ${tag ? `${tag} ` : ""}${escapeForTerminal(item.title || item.short)}${suffix} (\`${targetUri}\`)`);
        }
        if (section.total !== null && section.total > section.items.length) {
          lines.push(`- _+${String(section.total - section.items.length)} more_`);
        }
      }
      lines.push("");
    }
    return lines.join("\n").trimEnd();
  }

  const useAnsi = format === "ansi" && opts.color !== false;
  const scopeLabel = escapeForTerminal(formatScopeHeader(doc));
  const viewLabel = escapeForTerminal(doc.view);
  const headerPlain = `niwa ${viewLabel} · ${scopeLabel}`;
  const header = useAnsi ? `${ANSI_BOLD}${headerPlain}${ANSI_RESET}` : headerPlain;
  const lines: string[] = [header];

  if (doc.sections.length === 0) {
    lines.push(useAnsi ? `  ${ANSI_DIM}no events${ANSI_RESET}` : "  no events");
    return lines.join("\n");
  }

  for (const section of doc.sections) {
    lines.push("");
    lines.push(
      ...formatSectionLines(
        section,
        useAnsi,
        now,
        opts.width,
        opts.oscLinks === true && useAnsi,
        opts.webOrigin,
      ),
    );
  }
  return lines.join("\n");
}
