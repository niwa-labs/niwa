/**
 * shell.ts — zero-Zod Unicode display width, terminal/shell sanitization, measure formatting,
 * and plain / ANSI / tmux / zsh / starship / Markdown glance encoders.
 *
 * Security & terminal invariants:
 * - Control characters (C0, DEL, C1), ANSI escape injections, and Unicode bidi overrides/isolates
 *   are stripped from every untrusted string before rendering.
 * - tmux `#(...)` / `#[...]` / `#{...}` sequences are neutralized by doubling `#` -> `##`.
 * - zsh `%` prompt directives and shell command substitutions (`$(...)`, `` `...` ``) are escaped.
 * - Status indicators remain meaningful without color, icons, or ANSI sequences.
 * - Width truncation counts terminal display columns (`Bun.stringWidth`) and drops secondary
 *   measures and lower-priority items before truncating high-priority text.
 */

import {
  brailleToolBar,
  compactProgressBar,
  niwaFrame,
  niwaSymbol,
  phaseSegmentedBar,
} from "@niwa-labs/surface/encoders";
import type {
  GlanceDoc,
  Item,
  Measure,
  ProgressNode,
  ProgressSummary,
  SectionDoc,
  Severity,
} from "@niwa-labs/surface/contract";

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
const ANSI_GREEN = "\x1b[32m";
const ANSI_YELLOW = "\x1b[33m";
const ANSI_RED = "\x1b[31m";
const ANSI_BOLD_CYAN = "\x1b[1;36m";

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
  const safe = Math.max(0, Math.floor(seconds));
  if (safe < 60) return `${String(safe)}s`;
  const mins = Math.round(safe / 60);
  if (mins < 60) return `${String(mins)}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${String(hours)}h${String(remMins)}m` : `${String(hours)}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${String(days)}d${String(remHours)}h` : `${String(days)}d`;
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
  /** Explicit activity/session focus that overrides background-session suppression. */
  readonly focus?: string;
}

/** Extract the active worker count from a mission/run item worker-labelled count measure. */
function activeWorkerCount(item: Item): number | undefined {
  for (const measure of item.measures) {
    if (measure.kind !== "count") continue;
    const label = measure.label;
    if (typeof label !== "string" || !/worker/i.test(label)) continue;
    if (!Number.isFinite(measure.value)) return undefined;
    return Math.max(0, Math.trunc(measure.value));
  }
  return undefined;
}

const UNIT_SUFFIX: Readonly<Record<ProgressSummary["unit"], string>> = {
  rounds: "r",
  turns: "t",
  steps: "s",
  items: "i",
  "lower-bound": "u",
};

function leafRounds(nodes: readonly ProgressNode[]): number {
  let total = 0;
  for (const node of nodes) {
    if (node.children !== undefined && node.children.length > 0) {
      total += leafRounds(node.children);
    } else {
      total += node.rounds ?? 0;
    }
  }
  return total;
}

function activityRoundCount(progress: ProgressSummary): number {
  if (progress.criticalSteps > 0) return progress.criticalSteps;
  return leafRounds(progress.tree);
}

/** Render one universal progress summary body (bounded bar, fraction percent, estimate, or counter). */
function activityProgressText(progress: ProgressSummary, ascii: boolean, barWidth: number): string {
  if (progress.done !== undefined && progress.total !== undefined && progress.total > 0) {
    if (progress.toolCalls !== undefined && progress.toolCalls > 0) {
      const ticks = Math.max(0, progress.toolCalls);
      const bar = brailleToolBar(ticks, {
        width: barWidth,
        ascii,
        ...(progress.estimatedCalls === undefined ? {} : { estimate: progress.estimatedCalls }),
        done: progress.done >= progress.total,
      });
      return `${bar} ${String(ticks)}c · ${String(progress.done)}/${String(progress.total)}`;
    }
    const bar = compactProgressBar(progress.done, progress.total, { ascii, width: barWidth });
    return `${bar} ${String(progress.done)}/${String(progress.total)}`;
  }
  if (progress.fraction !== undefined && Number.isFinite(progress.fraction)) {
    const ratio = Math.max(0, Math.min(1, progress.fraction));
    const bar = compactProgressBar(ratio * 100, 100, { ascii, width: barWidth });
    return `${bar} ${String(Math.round(ratio * 100))}%`;
  }
  const suffix = UNIT_SUFFIX[progress.unit] ?? "u";
  const rounds = activityRoundCount(progress);
  const calls = progress.toolCalls ?? 0;
  if (progress.estimatedRounds !== undefined && progress.estimatedRounds > 0) {
    const est = progress.estimatedRounds;
    return rounds > est ? `${String(rounds)}/~${String(est)}${suffix}` : `~${String(rounds)}/${String(est)}${suffix}`;
  }
  if (progress.estimatedCalls !== undefined && progress.estimatedCalls > 0) {
    const est = progress.estimatedCalls;
    return calls > est ? `${String(calls)}/~${String(est)}c` : `~${String(calls)}/${String(est)}c`;
  }
  if (progress.unit === "rounds") return `${String(rounds)}r`;
  if (calls > 0) return `${String(calls)}c`;
  if (progress.criticalSteps > 0) return `${String(progress.criticalSteps)}${suffix}`;
  if (progress.totalWork > 0) return `${String(progress.totalWork)}${suffix}`;
  return `0${suffix}`;
}

interface ActivityProgressParts {
  readonly text: string;
  readonly workerCount: number | undefined;
}

function activityProgressParts(
  item: Item,
  opts: { readonly ascii?: boolean; readonly barWidth?: number } = {},
): ActivityProgressParts | undefined {
  const progress = item.progress;
  if (progress === undefined) return undefined;
  return {
    text: activityProgressText(progress, opts.ascii === true, opts.barWidth ?? 6),
    workerCount: activeWorkerCount(item),
  };
}

function subjectIdOf(item: Item): string | undefined {
  const subject = item.subject;
  if ("id" in subject && subject.id !== undefined) return String(subject.id);
  return undefined;
}

function relatedRefIds(item: Item, kind: string): string[] {
  const out: string[] = [];
  for (const ref of item.related ?? []) {
    if (ref.kind === kind && "id" in ref && ref.id !== undefined) out.push(String(ref.id));
  }
  return out;
}

function missionIdOf(item: Item): string | undefined {
  if (item.subject.kind === "mission") {
    const subjectId = subjectIdOf(item);
    if (subjectId !== undefined) return subjectId;
  }
  if (item.id.startsWith("mission/")) return item.id.slice("mission/".length);
  const open = item.open;
  if (open.type === "entity" && open.ref.kind === "mission" && "id" in open.ref) {
    return String(open.ref.id);
  }
  return undefined;
}

function isMissionActivity(item: Item): boolean {
  return missionIdOf(item) !== undefined;
}

function sessionIdOf(item: Item): string | undefined {
  if (item.subject.kind === "session") {
    const subjectId = subjectIdOf(item);
    if (subjectId !== undefined) return subjectId;
  }
  if (item.session !== undefined && item.session.length > 0) return item.session;
  if (item.id.startsWith("session/")) return item.id.slice("session/".length);
  if (item.id.startsWith("session-tree/")) return item.id.slice("session-tree/".length);
  return undefined;
}

function isSessionActivity(item: Item): boolean {
  return item.subject.kind === "session" || item.id.startsWith("session/") || item.id.startsWith("session-tree/");
}

/**
 * Internal background sessions are marked with `origin: "system"` by the sessions source.
 * Session alerts (MCP/spend), non-session items, and run-linked sessions are not background rows.
 */
function isBackgroundSystemSession(item: Item): boolean {
  if (item.origin !== "system") return false;
  if (item.subject.kind !== "session") return false;
  if (item.slice === "sessions.mcp" || item.slice === "sessions.spend") return false;
  if (item.id.startsWith("session-mcp/") || item.id.startsWith("session-spend/")) return false;
  if (item.run !== undefined && item.run.length > 0) return false;
  if (relatedRefIds(item, "run").length > 0) return false;
  return true;
}

function isRunActivity(item: Item): boolean {
  return item.subject.kind === "run" || item.id.startsWith("workflow-run/") || item.id.startsWith("run/");
}

function ownRunIds(item: Item): string[] {
  const ids = new Set<string>();
  if (item.run !== undefined && item.run.length > 0) ids.add(item.run);
  if (item.subject.kind === "run") {
    const subjectId = subjectIdOf(item);
    if (subjectId !== undefined) ids.add(subjectId);
  }
  if (item.id.startsWith("workflow-run/")) ids.add(item.id.slice("workflow-run/".length));
  if (item.id.startsWith("run/")) ids.add(item.id.slice("run/".length));
  return [...ids];
}

const RAW_ID_TEXT_RE = /^(?:run-|s-|m_|mission-|session-|session\/|mission\/|workflow-run\/|op-|req-)[A-Za-z0-9._-]+$/i;

function looksLikeRawId(raw: string, item: Item): boolean {
  const text = raw.trim();
  if (text.length === 0) return true;
  if (text === item.id) return true;
  const subjectId = subjectIdOf(item);
  if (subjectId !== undefined && text === subjectId) return true;
  if (item.run !== undefined && text === item.run) return true;
  if (item.session !== undefined && text === item.session) return true;
  return RAW_ID_TEXT_RE.test(text);
}

/** Prefer a clean activity title; fall back to short only when missing or a raw identifier. */
function activityLabel(item: Item): string {
  const rawBadge = (item.badge ?? "").trim();
  const badge = escapeForTerminal(rawBadge);
  if (badge.length > 0 && !looksLikeRawId(rawBadge, item)) return badge;
  const rawTitle = (item.title ?? "").trim();
  const rawShort = (item.short ?? "").trim();
  const title = escapeForTerminal(rawTitle);
  const short = escapeForTerminal(rawShort);
  if (title.length > 0 && !looksLikeRawId(rawTitle, item)) return title;
  if (short.length > 0 && !looksLikeRawId(rawShort, item)) return short;
  if (title.length > 0) return title;
  if (short.length > 0) return short;
  const subjectId = subjectIdOf(item);
  return subjectId !== undefined ? escapeForTerminal(subjectId) : "niwa";
}

const REDACTED_SESSION_TITLE_RE = /^(?:Дочерняя\s+)?Сессия(?:\s|$)/;

/** Generic line labels keep activity titles except redacted session placeholders use the harness short. */
function genericActivityLabel(item: Item): string {
  if (item.progress === undefined) return item.short || item.title;
  const rawTitle = (item.title ?? "").trim();
  if (item.subject.kind === "session" && REDACTED_SESSION_TITLE_RE.test(rawTitle)) {
    const rawShort = (item.short ?? "").trim();
    if (rawShort.length > 0 && !looksLikeRawId(rawShort, item)) return escapeForTerminal(rawShort);
  }
  return activityLabel(item);
}

/** Exact subject/id matches outrank indirect run/session linkage when focusing. */
function focusMatchRank(item: Item, focus: string): number | undefined {
  const subjectId = subjectIdOf(item);
  if (subjectId !== undefined && subjectId === focus) return 0;
  if (item.id === focus) return 0;
  for (const prefix of ["workflow-run/", "mission/", "session/", "session-tree/", "run/", "plan/"]) {
    if (item.id === `${prefix}${focus}`) return 0;
  }
  if (item.run === focus || item.session === focus) return 1;
  return undefined;
}

function isTerminalFailedRunItem(item: Item): boolean {
  if (item.subject.kind !== "run" && !item.id.startsWith("workflow-run/")) return false;
  if (item.short === "Ошибка") return true;
  const commands = item.commands.map((command) => String(command));
  const hasRevise = commands.some((command) => command === "workflow.revise" || command.endsWith(".revise"));
  const hasResume = commands.some((command) => command === "workflow.resume" || command.endsWith(".resume"));
  if (commands.length === 2 && hasRevise && hasResume) return true;
  const tree = item.progress?.tree;
  if (tree === undefined || tree.length === 0) return false;
  let sawFailed = false;
  let sawLive = false;
  const walk = (nodes: readonly ProgressNode[]): void => {
    for (const node of nodes) {
      if (node.state === "failed") sawFailed = true;
      if (node.state === "active" || node.state === "waiting" || node.state === "blocked") sawLive = true;
      if (node.children !== undefined) walk(node.children);
    }
  };
  walk(tree);
  return sawFailed && !sawLive;
}

function isInactiveActivity(item: Item): boolean {
  return item.severity === "quiet" || isTerminalFailedRunItem(item);
}

interface ProgressActivity {
  readonly item: Item;
  readonly label: string;
  readonly progress: ProgressSummary;
}

interface Entry {
  readonly item: Item;
  readonly index: number;
}

function progressTreeTexts(nodes: readonly ProgressNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    out.push(node.id.toLowerCase(), node.title.toLowerCase());
    if (node.children !== undefined) out.push(...progressTreeTexts(node.children));
  }
  return out;
}

function hasPhaseText(texts: readonly string[], phase: string): boolean {
  const pattern = new RegExp(`(^|[^a-z0-9])${phase}([^a-z0-9]|$)`);
  return texts.some((text) => pattern.test(text));
}

function isDevStartRun(item: Item): boolean {
  const ownTexts = [item.id, item.title, item.short].filter((v): v is string => typeof v === "string").map((v) => v.toLowerCase());
  if (ownTexts.some((text) => text.includes("dev.start") || text.includes("dev-start"))) return true;
  const treeTexts = progressTreeTexts(item.progress?.tree ?? []);
  return hasPhaseText(treeTexts, "route") && hasPhaseText(treeTexts, "execute") && hasPhaseText(treeTexts, "verify") && hasPhaseText(treeTexts, "deliver");
}

function devStartExecuteWaiting(item: Item): boolean {
  const nodes = item.progress?.tree ?? [];
  const walk = (list: readonly ProgressNode[]): boolean => {
    for (const node of list) {
      const text = `${node.id} ${node.title}`.toLowerCase();
      if (hasPhaseText([text], "execute") && (node.state === "waiting" || node.state === "blocked")) return true;
      if (node.children !== undefined && walk(node.children)) return true;
    }
    return false;
  };
  return walk(nodes);
}

function isSwarmSupervisorTitle(value: string | undefined): boolean {
  return value !== undefined && /^swarm m_[a-z0-9_-]+$/i.test(value.trim());
}

function findProgressNode(nodes: readonly ProgressNode[], id: string): ProgressNode | undefined {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children !== undefined) {
      const found = findProgressNode(node.children, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function progressFromNode(node: ProgressNode, parent: ProgressSummary): ProgressSummary {
  const rounds = node.rounds ?? (node.children !== undefined ? leafRounds(node.children) : 0);
  return {
    unit: parent.unit,
    criticalSteps: rounds,
    totalWork: rounds,
    parallelism: null,
    ...(node.done === undefined ? {} : { done: node.done }),
    ...(node.total === undefined ? {} : { total: node.total }),
    ...(node.toolCalls === undefined ? {} : { toolCalls: node.toolCalls }),
    ...(node.estimatedCalls === undefined ? {} : { estimatedCalls: node.estimatedCalls }),
    ...(node.estimatedRounds === undefined ? {} : { estimatedRounds: node.estimatedRounds }),
    ...(node.estimateSource === undefined ? {} : { estimateSource: node.estimateSource }),
    tree: node.children ?? [node],
  };
}

/**
 * Shared universal activity selection for single-line status renderers.
 *
 * Every active item with progress is ranked uniformly in view order. Internal supervisor
 * workflow runs, child runs, and worker/child sessions are suppressed, and inner missions
 * linked to a present parent run collapse without double-counting. Background system
 * sessions stay hidden unless an explicit focus id selects them; an explicit focus id
 * also selects a nested activity directly before suppression.
 */
function selectProgressActivities(doc: GlanceDoc, opts: { readonly focus?: string } = {}): ProgressActivity[] {
  const focus = opts.focus?.trim();
  const focusActive = focus !== undefined && focus.length > 0;
  const all: Entry[] = [];
  for (const section of doc.sections) {
    if (section.status === "unavailable") continue;
    for (const item of section.items) {
      if (!focusActive && isBackgroundSystemSession(item)) continue;
      all.push({ item, index: all.length });
    }
  }
  const withProgress = all.filter((entry) => entry.item.progress !== undefined);
  if (focus !== undefined && focus.length > 0) {
    const focusable = withProgress.filter((entry) => !isInactiveActivity(entry.item));
    const ranked: Array<{ readonly entry: Entry; readonly rank: number }> = [];
    for (const entry of focusable) {
      const rank = focusMatchRank(entry.item, focus);
      if (rank !== undefined) ranked.push({ entry, rank });
    }
    if (ranked.length > 0) {
      ranked.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.entry.index - b.entry.index));
      const best = ranked[0]!.entry;
      return [{ item: best.item, label: activityLabel(best.item), progress: best.item.progress! }];
    }
    for (const entry of focusable) {
      const parentProgress = entry.item.progress;
      if (parentProgress === undefined) continue;
      const node = findProgressNode(parentProgress.tree, focus);
      if (node === undefined) continue;
      const nodeProgress = progressFromNode(node, parentProgress);
      const syntheticItem: Item = {
        ...entry.item,
        id: `focus/${node.id}`,
        title: node.title,
        short: node.title || node.id,
        measures: [],
        progress: nodeProgress,
      };
      const nodeLabel = escapeForTerminal(node.title.trim().length > 0 ? node.title : node.id);
      return [{ item: syntheticItem, label: nodeLabel, progress: nodeProgress }];
    }
    return [];
  }

  let entries = withProgress.filter((entry) => !isInactiveActivity(entry.item));
  const initialEntries = [...entries];

  // Collect mission ids and supervisor run ids referenced by active missions.
  const supervisorRunIds = new Set<string>();
  for (const entry of initialEntries) {
    if (!isMissionActivity(entry.item)) continue;
    for (const id of ownRunIds(entry.item)) supervisorRunIds.add(id);
    for (const id of relatedRefIds(entry.item, "run")) supervisorRunIds.add(id);
  }

  // Build parent/child run map from explicit related run refs and optional parentRun fields.
  const parentRunMap = new Map<string, string>();
  for (const entry of initialEntries) {
    if (!isRunActivity(entry.item)) continue;
    const own = ownRunIds(entry.item);
    const ownSet = new Set(own);
    const parentRefs = relatedRefIds(entry.item, "run").filter((id) => !ownSet.has(id));
    const rawParent = (entry.item as Item & { readonly parentRun?: unknown }).parentRun;
    if (typeof rawParent === "string" && rawParent.length > 0 && !ownSet.has(rawParent)) parentRefs.push(rawParent);
    for (const id of own) {
      const existing = parentRunMap.get(id);
      if (existing === undefined && parentRefs.length > 0) parentRunMap.set(id, parentRefs[0]!);
    }
  }

  // Run ids that belong to any active non-session run/mission supervisor (for session linkage).
  const activeRunIds = new Set<string>();
  for (const entry of initialEntries) {
    if (isSessionActivity(entry.item) || isMissionActivity(entry.item)) continue;
    if (!isRunActivity(entry.item)) continue;
    for (const id of ownRunIds(entry.item)) activeRunIds.add(id);
  }
  for (const id of supervisorRunIds) activeRunIds.add(id);

  // Suppress internal Swarm supervisor workflow runs.
  entries = entries.filter((entry) => {
    const item = entry.item;
    if (isMissionActivity(item) || !isRunActivity(item)) return true;
    if (isSwarmSupervisorTitle(item.title) || isSwarmSupervisorTitle(item.short)) return false;
    return !ownRunIds(item).some((id) => supervisorRunIds.has(id));
  });

  // Suppress child runs whose parent run is already present in the document.
  const presentRunIds = new Set<string>();
  for (const entry of entries) {
    if (!isRunActivity(entry.item)) continue;
    for (const id of ownRunIds(entry.item)) presentRunIds.add(id);
  }
  entries = entries.filter((entry) => {
    const item = entry.item;
    if (!isRunActivity(item)) return true;
    const own = new Set(ownRunIds(item));
    const parentIds = relatedRefIds(item, "run").filter((id) => !own.has(id));
    const rawParent = (item as Item & { readonly parentRun?: unknown }).parentRun;
    if (typeof rawParent === "string" && rawParent.length > 0 && !own.has(rawParent)) parentIds.push(rawParent);
    return !parentIds.some((id) => presentRunIds.has(id));
  });

  // Explicit run -> mission links count only from runs that survive suppression.
  const runLinkedMissionIds = new Set<string>();
  for (const entry of entries) {
    if (isSessionActivity(entry.item) || isMissionActivity(entry.item) || !isRunActivity(entry.item)) continue;
    for (const id of relatedRefIds(entry.item, "mission")) {
      runLinkedMissionIds.add(id);
      if (id.startsWith("mission/")) runLinkedMissionIds.add(id.slice("mission/".length));
    }
  }

  // Collect session ownership from active non-session items and parent session trees.
  const ownedSessionSources = new Map<string, Set<Item>>();
  const sessionParentById = new Map<string, string>();
  const addOwnedSession = (sessionId: string, source: Item): void => {
    if (sessionId.length === 0) return;
    let set = ownedSessionSources.get(sessionId);
    if (set === undefined) {
      set = new Set<Item>();
      ownedSessionSources.set(sessionId, set);
    }
    set.add(source);
  };
  const walkOwners = (nodes: readonly ProgressNode[], source: Item): void => {
    for (const node of nodes) {
      if (node.owner !== undefined && node.owner.length > 0) addOwnedSession(node.owner, source);
      if (node.id.length > 0) addOwnedSession(node.id, source);
      if (node.children !== undefined) walkOwners(node.children, source);
    }
  };
  for (const entry of initialEntries) {
    const item = entry.item;
    if (isSessionActivity(item)) {
      const ownSessionId = sessionIdOf(item);
      const rootNode = item.progress?.tree[0];
      if (ownSessionId !== undefined && rootNode !== undefined) {
        if (rootNode.id === ownSessionId && rootNode.children !== undefined) {
          const walkChildren = (nodes: readonly ProgressNode[]): void => {
            for (const node of nodes) {
              addOwnedSession(node.id, item);
              if (node.children !== undefined) walkChildren(node.children);
            }
          };
          walkChildren(rootNode.children);
        } else if (rootNode.id !== ownSessionId) {
          sessionParentById.set(ownSessionId, rootNode.id);
        }
      }
      continue;
    }
    if (item.session !== undefined && item.session.length > 0) addOwnedSession(item.session, item);
    for (const id of relatedRefIds(item, "session")) addOwnedSession(id, item);
    if (item.progress !== undefined) walkOwners(item.progress.tree, item);
  }

  // Deduplicate sessions by subject id, preferring sessions.running over sessions.tree.
  const sessionGroups = new Map<string, Entry>();
  const nonSessionEntries: Entry[] = [];
  const sessionPriority = (item: Item): number => {
    let score = 0;
    if (item.slice === "sessions.running") score += 10;
    if (item.slice === "sessions.tree") score -= 5;
    if (item.id.startsWith("session/")) score += 2;
    if (item.id.startsWith("session-tree/")) score -= 2;
    if (item.severity !== "quiet") score += 5;
    return score;
  };
  for (const entry of entries) {
    if (!isSessionActivity(entry.item)) {
      nonSessionEntries.push(entry);
      continue;
    }
    const sessionId = sessionIdOf(entry.item) ?? `item:${entry.item.id}`;
    const existing = sessionGroups.get(sessionId);
    if (existing === undefined || sessionPriority(entry.item) > sessionPriority(existing.item)) {
      sessionGroups.set(sessionId, entry);
    }
  }
  const keptSessions: Entry[] = [];
  const presentSessionIds = new Set<string>();
  for (const entry of entries) {
    if (!isSessionActivity(entry.item)) continue;
    const id = sessionIdOf(entry.item);
    if (id !== undefined) presentSessionIds.add(id);
  }
  for (const entry of sessionGroups.values()) {
    const item = entry.item;
    const sessionId = sessionIdOf(item);
    if (sessionId !== undefined) {
      const sources = ownedSessionSources.get(sessionId);
      if (sources !== undefined && [...sources].some((source) => source !== item)) continue;
      const parentSessionId = sessionParentById.get(sessionId);
      if (parentSessionId !== undefined && presentSessionIds.has(parentSessionId)) continue;
    }
    if (item.run !== undefined && activeRunIds.has(item.run)) continue;
    if (relatedRefIds(item, "run").some((id) => activeRunIds.has(id))) continue;
    keptSessions.push(entry);
  }
  entries = [...nonSessionEntries, ...keptSessions];

  // Collapse linked parent wrapper runs and inner missions into a single top-level activity.
  // When a Swarm mission carries richer live progress (worker tree or tool calls) than its
  // outer wrapper run (such as dev.start waiting on swarm.closed), keep the mission's progress
  // and adopt the wrapper run's concise human title when available.
  const suppressedItems = new Set<Item>();
  const labelOverrideByItem = new Map<Item, string>();
  const topLevelRunsById = new Map<string, Item>();
  for (const entry of entries) {
    if (!isRunActivity(entry.item)) continue;
    for (const id of ownRunIds(entry.item)) topLevelRunsById.set(id, entry.item);
  }
  const runByLinkedMissionId = new Map<string, Item>();
  for (const entry of entries) {
    if (isSessionActivity(entry.item) || isMissionActivity(entry.item) || !isRunActivity(entry.item)) continue;
    for (const id of relatedRefIds(entry.item, "mission")) {
      runByLinkedMissionId.set(id, entry.item);
      if (id.startsWith("mission/")) runByLinkedMissionId.set(id.slice("mission/".length), entry.item);
    }
  }
  const isHumanWrapperTitle = (label: string): boolean =>
    label.length > 0 && label !== "dev.start" && !/^run-[0-9a-f]+$/i.test(label);
  const missionIsRicherThanRun = (mission: Item): boolean => {
    const p = mission.progress;
    if (p === undefined) return false;
    return (p.tree !== undefined && p.tree.length > 0) || (p.toolCalls !== undefined && p.toolCalls > 0);
  };
  const collapseRunMissionPair = (parentRun: Item, mission: Item): void => {
    if (missionIsRicherThanRun(mission)) {
      suppressedItems.add(parentRun);
      const runLabel = activityLabel(parentRun);
      const missionLabel = activityLabel(mission);
      if (isHumanWrapperTitle(runLabel) && (missionLabel.length > 40 || runLabel.length < missionLabel.length)) {
        labelOverrideByItem.set(mission, runLabel);
      }
      return;
    }
    suppressedItems.add(mission);
  };
  const resolveRunChain = (runId: string): string => {
    let current = runId;
    const seen = new Set<string>();
    while (parentRunMap.has(current) && !seen.has(current)) {
      seen.add(current);
      current = parentRunMap.get(current)!;
    }
    return current;
  };
  for (const entry of entries) {
    if (!isMissionActivity(entry.item)) continue;
    const missionId = missionIdOf(entry.item);
    if (missionId !== undefined && runLinkedMissionIds.has(missionId)) {
      const parentRun = runByLinkedMissionId.get(missionId);
      if (parentRun !== undefined) collapseRunMissionPair(parentRun, entry.item);
      else suppressedItems.add(entry.item);
      continue;
    }
    const linked = new Set<string>();
    for (const id of ownRunIds(entry.item)) linked.add(id);
    for (const id of relatedRefIds(entry.item, "run")) linked.add(id);
    let matchedRun: Item | undefined;
    for (const id of linked) {
      matchedRun = topLevelRunsById.get(id) ?? topLevelRunsById.get(resolveRunChain(id));
      if (matchedRun !== undefined) break;
    }
    if (matchedRun !== undefined) {
      collapseRunMissionPair(matchedRun, entry.item);
    }
  }

  // Same-root dev.start heuristic: only when exactly one unlinked mission shares the root
  // with a dev.start run whose Execute phase waits, never merely because roots match.
  const remainingMissions = entries.filter((entry) => isMissionActivity(entry.item) && !suppressedItems.has(entry.item));
  for (const entry of entries) {
    const item = entry.item;
    if (!isRunActivity(item) || suppressedItems.has(item)) continue;
    if (!isDevStartRun(item) || !devStartExecuteWaiting(item) || item.root === undefined) continue;
    const matches = remainingMissions.filter((m) => m.item.root === item.root);
    if (matches.length === 1) collapseRunMissionPair(item, matches[0]!.item);
  }

  return entries
    .filter((entry) => !suppressedItems.has(entry.item))
    .sort((a, b) => a.index - b.index)
    .map((entry) => ({
      item: entry.item,
      label: labelOverrideByItem.get(entry.item) ?? activityLabel(entry.item),
      progress: entry.item.progress!,
    }));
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
  const focus = opts.focus?.trim();
  const focusActive = focus !== undefined && focus.length > 0;
  const selectedActivityItems = new Set(
    selectProgressActivities(doc, focusActive && focus !== undefined ? { focus } : {}).map((activity) => activity.item),
  );
  const items = collectOrderedItems(doc)
    .filter(
      (item) =>
        !isBackgroundSystemSession(item) ||
        (focusActive && focus !== undefined && focusMatchRank(item, focus) !== undefined),
    )
    .filter((item) => {
      if (item.progress === undefined) return true;
      if (item.severity === "act" || item.severity === "urgent") return true;
      if (isInactiveActivity(item)) return false;
      return selectedActivityItems.has(item);
    })
    .slice(0, maxItems);

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const tag = severityTag(item.severity);
    const tagPrefix = tag ? `${tag} ` : "";
    const tagWidth = displayWidth(tagPrefix);
    const prefixWidth =
      segments.length === 0
        ? 0
        : segments.reduce((sum, segment) => sum + displayWidth(segment.plainText), 0) +
          segments.length * displayWidth(sepPlain);
    const rawLabel = genericActivityLabel(item);
    const progressParts = activityProgressParts(item);

    let chosenSecondary: string | undefined;
    if (progressParts !== undefined) {
      const withWorkers =
        progressParts.workerCount !== undefined && progressParts.workerCount > 0
          ? `${progressParts.text} · ${String(progressParts.workerCount)}w`
          : progressParts.text;
      const fullLabelWidth = displayWidth(escapeForFormat(rawLabel, format));
      const withWorkersWidth = prefixWidth + tagWidth + fullLabelWidth + 1 + displayWidth(withWorkers) + 2;
      chosenSecondary =
        maxWidth !== undefined && withWorkersWidth > maxWidth && withWorkers !== progressParts.text
          ? progressParts.text
          : withWorkers;
    } else if (item.measures[0] !== undefined) {
      chosenSecondary = formatMeasure(item.measures[0], now);
    }

    let label: string;
    if (progressParts !== undefined && maxWidth !== undefined && chosenSecondary !== undefined) {
      const available = maxWidth - prefixWidth - tagWidth - 1 - (displayWidth(chosenSecondary) + 2);
      const fullEscaped = escapeForFormat(rawLabel, format);
      if (available >= 1 && displayWidth(fullEscaped) > available) {
        let budget = available;
        let fitted = escapeForFormat(truncateToWidth(rawLabel, budget), format);
        let guard = 0;
        while (displayWidth(fitted) > available && budget > 1 && guard < 32) {
          budget = Math.max(1, budget - Math.max(1, displayWidth(fitted) - available));
          fitted = escapeForFormat(truncateToWidth(rawLabel, budget), format);
          guard += 1;
        }
        label = fitted;
      } else {
        label = fullEscaped;
      }
    } else {
      label = escapeForFormat(rawLabel, format);
    }
    const primaryPlain = tag ? `${tag} ${label}` : label;
    const primaryStyled = colorize(primaryPlain, item.severity, useAnsi);
    const firstMeasure =
      chosenSecondary !== undefined && chosenSecondary.length > 0
        ? escapeForFormat(chosenSecondary, format)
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

const AGY_STATUSLINE_DEFAULT_WIDTH = 78;
const AGY_STATUSLINE_BAR_WIDTH = 6;
const AGY_SINGLELINE_TITLE_MAX = 28;

export interface RenderAgyStatuslineOptions {
  /** Visible column budget (default 78, clamped to 1..400). */
  readonly width?: number;
  /** Render the compact progress bar with ASCII characters instead of Unicode blocks. */
  readonly ascii?: boolean;
  /** Wrap the line in standard SGR ANSI styling terminated with a reset. */
  readonly color?: boolean;
  /** Restrict the status line to the mission with this id. */
  readonly mission?: string;
  /** Select one active or nested activity directly by id. */
  readonly focus?: string;
}

interface AgyPiece {
  readonly sep: string;
  readonly text: string;
  readonly sgr: string;
}

function activityMatchesMission(item: Item, missionId: string): boolean {
  if (missionIdOf(item) === missionId) return true;
  if (item.id === missionId || item.id === `mission/${missionId}` || item.id === `mission:${missionId}`) return true;
  const subjectId = subjectIdOf(item);
  if (subjectId === missionId) return true;
  return relatedRefIds(item, "mission").includes(missionId);
}

function renderAgyCandidate(activity: ProgressActivity, opts: RenderAgyStatuslineOptions, extraActivities: number): string {
  const rawWidth = opts.width ?? AGY_STATUSLINE_DEFAULT_WIDTH;
  const width = Number.isFinite(rawWidth) ? Math.max(1, Math.min(400, Math.floor(rawWidth))) : AGY_STATUSLINE_DEFAULT_WIDTH;
  const ascii = opts.ascii === true;
  const item = activity.item;
  const label = agyFitText(activity.label, AGY_SINGLELINE_TITLE_MAX);
  const progressPiece = activityProgressText(activity.progress, ascii, AGY_STATUSLINE_BAR_WIDTH);
  const workers = activeWorkerCount(item);
  const workerPiece = workers !== undefined && workers > 0 ? `${String(workers)}w` : undefined;
  const badge = extraActivities > 0 ? `+${String(extraActivities)}` : undefined;

  const assemble = (includeWorkers: boolean, labelValue: string): AgyPiece[] => {
    const pieces: AgyPiece[] = [{ sep: "", text: labelValue, sgr: ANSI_BOLD_CYAN }];
    if (progressPiece.length > 0) pieces.push({ sep: " ", text: progressPiece, sgr: ANSI_GREEN });
    if (includeWorkers && workerPiece !== undefined) {
      pieces.push({ sep: " · ", text: workerPiece, sgr: ANSI_DIM });
    }
    if (badge !== undefined) pieces.push({ sep: " ", text: badge, sgr: ANSI_YELLOW });
    return pieces;
  };
  const plainOf = (pieces: readonly AgyPiece[]): string => pieces.map((p) => `${p.sep}${p.text}`).join("");

  let pieces = assemble(true, label);
  let plain = plainOf(pieces);
  if (displayWidth(plain) > width && workerPiece !== undefined) {
    pieces = assemble(false, label);
    plain = plainOf(pieces);
  }
  if (displayWidth(plain) > width) {
    const rest = plainOf(assemble(false, ""));
    const available = Math.max(1, width - displayWidth(rest));
    const clippedLabel = truncateToWidth(label, available);
    pieces = assemble(false, clippedLabel);
    plain = plainOf(pieces);
  }
  if (displayWidth(plain) > width) {
    const clipped = truncateToWidth(plain, width);
    return opts.color === true ? `${ANSI_CYAN}${clipped}${ANSI_RESET}` : clipped;
  }
  if (opts.color !== true) return plain;
  let out = "";
  for (const piece of pieces) out += `${piece.sep}${piece.sgr}${piece.text}${ANSI_RESET}`;
  return out.endsWith(ANSI_RESET) ? out : `${out}${ANSI_RESET}`;
}

/**
 * Render one compact, width-bounded status line for the Antigravity CLI (`agy`).
 *
 * Uses the universal Niwa activity selection: any active item carrying a progress summary
 * (workflow/dev runs, Swarm missions, pstack/review runs, plans, or standalone sessions)
 * competes uniformly. Returns `""` when the host is offline, nothing is active, or a
 * mission/focus filter matches nothing so external widgets can hide.
 */
export function renderAgyStatusline(
  doc: GlanceDoc | null,
  opts: RenderAgyStatuslineOptions = {},
): string {
  if (doc === null) return "";
  const focus = opts.focus?.trim();
  let activities = selectProgressActivities(doc, focus !== undefined && focus.length > 0 ? { focus } : {});
  const missionFilter = opts.mission?.trim();
  if (missionFilter !== undefined && missionFilter.length > 0) {
    const matches = activities.filter((activity) => activityMatchesMission(activity.item, missionFilter));
    if (matches.length > 0) {
      activities = matches;
    } else if (focus === undefined || focus.length === 0) {
      const direct = selectProgressActivities(doc, { focus: missionFilter });
      const directMatches = direct.filter((activity) => activityMatchesMission(activity.item, missionFilter));
      activities = directMatches.length > 0 ? directMatches : direct;
    } else {
      activities = [];
    }
  }
  if (activities.length === 0) return "";
  return renderAgyCandidate(activities[0]!, opts, activities.length - 1);
}

/** Validated hints supplied by Antigravity CLI on stdin for the agy status line. */
export interface ParsedAgyStatusline {
  readonly valid: boolean;
  readonly conversationId?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly terminalWidth?: number;
}

// eslint-disable-next-line no-control-regex
const AGY_UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const AGY_ANSI_SEQ_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/;

function agySafeToken(value: unknown, maxLen = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return undefined;
  if (AGY_UNSAFE_TEXT_RE.test(trimmed) || AGY_ANSI_SEQ_RE.test(trimmed)) return undefined;
  if (/\s/.test(trimmed)) return undefined;
  return trimmed;
}

function agySafePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024) return undefined;
  if (AGY_UNSAFE_TEXT_RE.test(trimmed) || AGY_ANSI_SEQ_RE.test(trimmed)) return undefined;
  return trimmed;
}

function agyObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Parse Antigravity CLI status line stdin JSON into validated conversation/session hints.
 * Never throws on empty, partial, or malformed input.
 */
export function parseAgyStatuslineStdin(raw: string): ParsedAgyStatusline {
  if (typeof raw !== "string") return { valid: false };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { valid: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { valid: false };
  }
  const root = agyObject(parsed);
  if (root === undefined) return { valid: false };
  const workspace = agyObject(root["workspace"]);
  const conversationId = agySafeToken(root["conversationId"] ?? root["conversation_id"]);
  const sessionId = agySafeToken(root["sessionId"] ?? root["session_id"]);
  const cwd = agySafePath(root["cwd"] ?? workspace?.["current_dir"] ?? workspace?.["cwd"]);
  const rawWidth = root["terminal_width"] ?? root["terminalWidth"];
  const terminalWidth =
    typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0
      ? Math.max(1, Math.min(400, Math.floor(rawWidth)))
      : undefined;
  return {
    valid: true,
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(terminalWidth === undefined ? {} : { terminalWidth }),
  };
}

const AGY_MULTILINE_DEFAULT_WIDTH = 100;
const AGY_MULTILINE_PHASE_BAR_WIDTH = 10;
const AGY_MULTILINE_MINI_BAR_WIDTH = 6;
const AGY_MULTILINE_CHILD_BAR_WIDTH = 4;
const AGY_MULTILINE_TITLE_MAX = 22;
const AGY_MULTILINE_BADGE_MAX = 16;
const AGY_MULTILINE_MAX_ACTIVE_ROWS = 3;

export type AgyStatuslineRow = "summary" | "active" | "session";

export interface RenderAgyStatuslineMultilineOptions extends RenderAgyStatuslineOptions {
  /** Pinned current session id; also taken from `stdin.conversationId` / `stdin.sessionId`. */
  readonly currentSessionId?: string;
  /** Current working directory used to match a pinned session. */
  readonly currentCwd?: string;
  /** Parsed Antigravity stdin hints (ids, cwd, width). */
  readonly stdin?: ParsedAgyStatusline;
  /** Emit only one adaptive row for single-line exec widgets. */
  readonly row?: AgyStatuslineRow;
}

interface AgyPhaseTotals {
  completed: number;
  working: number;
  attention: number;
  failed: number;
  waiting: number;
}

interface AgyLineBuilder {
  plain: string;
  styled: string;
}

function agyNewLine(): AgyLineBuilder {
  return { plain: "", styled: "" };
}

function agyAddPart(builder: AgyLineBuilder, color: boolean, text: string, sgr?: string): void {
  if (text.length === 0) return;
  builder.plain += text;
  builder.styled += color && sgr !== undefined ? sgr + text + ANSI_RESET : text;
}

function agyAddRawPart(builder: AgyLineBuilder, color: boolean, plain: string, styled: string): void {
  if (plain.length === 0) return;
  builder.plain += plain;
  builder.styled += color ? styled : plain;
}

function agyFitText(text: string, available: number): string {
  if (available <= 0) return "";
  return displayWidth(text) <= available ? text : truncateToWidth(text, available);
}

function agyFitTitle(text: string, available: number, maxWidth = AGY_MULTILINE_TITLE_MAX): string {
  return agyFitText(text, Math.max(0, Math.min(available, maxWidth)));
}

function agyFinalizeLine(builder: AgyLineBuilder, color: boolean, width: number): string {
  if (displayWidth(builder.plain) <= width) return color ? builder.styled : builder.plain;
  const clipped = truncateToWidth(builder.plain, width);
  return color ? clipped + ANSI_RESET : clipped;
}

function agyEmptyPhaseTotals(): AgyPhaseTotals {
  return { completed: 0, working: 0, attention: 0, failed: 0, waiting: 0 };
}

function agyLeafNodes(nodes: readonly ProgressNode[]): ProgressNode[] {
  const leaves: ProgressNode[] = [];
  const walk = (list: readonly ProgressNode[]): void => {
    for (const node of list) {
      if (node.children !== undefined && node.children.length > 0) walk(node.children);
      else leaves.push(node);
    }
  };
  walk(nodes);
  return leaves;
}

function agyChildNodes(progress: ProgressSummary): readonly ProgressNode[] {
  const tree = progress.tree;
  if (tree.length === 0) return [];
  const first = tree[0];
  if (tree.length === 1 && first !== undefined && first.children !== undefined && first.children.length > 0) {
    return first.children;
  }
  return tree;
}

function agyHasNestedChildren(activity: ProgressActivity): boolean {
  const progress = activity.progress;
  if (progress.tree.some((node) => node.children !== undefined && node.children.length > 0)) return true;
  if (progress.tree.length > 1) return isMissionActivity(activity.item) || isRunActivity(activity.item);
  return false;
}

function agyProgressToolCalls(progress: ProgressSummary): number {
  if (progress.toolCalls !== undefined && Number.isFinite(progress.toolCalls)) {
    return Math.max(0, Math.trunc(progress.toolCalls));
  }
  let sum = 0;
  for (const leaf of agyLeafNodes(progress.tree)) {
    if (leaf.toolCalls !== undefined && Number.isFinite(leaf.toolCalls)) {
      sum += Math.max(0, Math.trunc(leaf.toolCalls));
    }
  }
  return sum;
}

function agyPhaseTotals(progress: ProgressSummary): AgyPhaseTotals {
  const totals = agyEmptyPhaseTotals();
  const leaves = agyLeafNodes(progress.tree);
  if (leaves.length > 0) {
    for (const leaf of leaves) {
      switch (leaf.state) {
        case "done":
          totals.completed += 1;
          break;
        case "active":
          totals.working += 1;
          break;
        case "blocked":
          totals.attention += 1;
          break;
        case "failed":
          totals.failed += 1;
          break;
        case "waiting":
        case "skipped":
          totals.waiting += 1;
          break;
      }
    }
    return totals;
  }
  if (progress.done !== undefined && progress.total !== undefined && progress.total > 0) {
    const total = Math.max(0, progress.total);
    const done = Math.max(0, Math.min(total, progress.done));
    totals.completed = done;
    totals.working = Math.max(0, total - done);
    return totals;
  }
  if (progress.fraction !== undefined && Number.isFinite(progress.fraction)) {
    totals.completed = progress.fraction >= 1 ? 1 : 0;
    totals.working = progress.fraction >= 1 ? 0 : 1;
    return totals;
  }
  totals.working = 1;
  return totals;
}

function agyAddPhaseTotals(target: AgyPhaseTotals, source: AgyPhaseTotals): void {
  target.completed += source.completed;
  target.working += source.working;
  target.attention += source.attention;
  target.failed += source.failed;
  target.waiting += source.waiting;
}

function agyPhaseTuple(totals: AgyPhaseTotals): readonly [number, number, number, number, number] {
  return [totals.completed, totals.working, totals.attention, totals.failed, totals.waiting];
}

function agyPhaseTotal(totals: AgyPhaseTotals): number {
  return totals.completed + totals.working + totals.attention + totals.failed + totals.waiting;
}

function agyProgressDone(progress: ProgressSummary): boolean {
  if (progress.done !== undefined && progress.total !== undefined && progress.total > 0) {
    return progress.done >= progress.total;
  }
  const leaves = agyLeafNodes(progress.tree);
  return leaves.length > 0 && leaves.every((leaf) => leaf.state === "done");
}

interface AgyStyledCell {
  readonly plain: string;
  readonly styled: string;
}

function agyElapsedLabel(activities: readonly ProgressActivity[], now: number | undefined): string | undefined {
  if (now === undefined || !Number.isFinite(now)) return undefined;
  let earliest: number | undefined;
  for (const activity of activities) {
    for (const measure of activity.item.measures) {
      if (measure.kind !== "time" || measure.meaning !== "since") continue;
      if (!Number.isFinite(measure.at) || measure.at <= 0) continue;
      if (earliest === undefined || measure.at < earliest) earliest = measure.at;
    }
  }
  if (earliest === undefined) return undefined;
  const elapsedSec = Math.floor((now - earliest) / 1000);
  if (elapsedSec < 1 || elapsedSec > 30 * 86_400) return undefined;
  return formatAbsSeconds(elapsedSec);
}

function agyFormatCalls(calls: number): string {
  return String(calls) + " calls";
}

function agyChildMark(state: ProgressNode["state"]): { readonly text: string; readonly sgr: string } | undefined {
  if (state === "done") return { text: "✓", sgr: ANSI_GREEN };
  if (state === "failed") return { text: "✗", sgr: ANSI_RED };
  if (state === "blocked") return { text: "!", sgr: ANSI_YELLOW };
  if (state === "waiting" || state === "skipped") return { text: "◦", sgr: ANSI_DIM };
  return undefined;
}

function agyChildBarColor(state: ProgressNode["state"]): string {
  if (state === "done") return ANSI_GREEN;
  if (state === "failed") return ANSI_RED;
  if (state === "blocked") return ANSI_YELLOW;
  if (state === "active") return ANSI_CYAN;
  return ANSI_DIM;
}

const AGY_BADGE_TRAILING_SEPARATORS = /[\s·\-—–/|:]+$/u;

function agyStripBadgeSeparators(text: string): string {
  return text.replace(AGY_BADGE_TRAILING_SEPARATORS, "").trim();
}

/** Fit a short 1-2 word badge for per-swarm rows without chopping mid-word when avoidable. */
function agyCompactBadge(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  const clean = agyStripBadgeSeparators(escapeForTerminal(text));
  if (clean.length === 0) return "";
  if (displayWidth(clean) <= maxWidth) return clean;
  const words = clean
    .split(/\s+/)
    .filter((w) => w.length > 0 && !/^[·\-—–/|:]+$/u.test(w));
  if (words.length >= 2) {
    let acc = "";
    for (const word of words) {
      const candidate = acc.length === 0 ? word : acc + " " + word;
      if (displayWidth(candidate) > maxWidth) break;
      acc = candidate;
    }
    const cleaned = agyStripBadgeSeparators(acc);
    if (cleaned.length > 0 && displayWidth(cleaned) >= Math.min(4, maxWidth)) {
      return cleaned;
    }
  }
  const clipped = agyStripBadgeSeparators(truncateToWidth(clean, maxWidth));
  return clipped.length > 0 ? clipped : truncateToWidth(clean, maxWidth);
}

function agyChildLabel(node: ProgressNode): string {
  const rawBadge = node.badge !== undefined ? escapeForTerminal(node.badge) : "";
  if (rawBadge.length > 0) return agyCompactBadge(rawBadge, 12);
  const rawTitle = escapeForTerminal(node.title ?? "");
  const rawOwner = node.owner !== undefined ? escapeForTerminal(node.owner) : "";
  const isRoleHandle =
    rawOwner.length > 0 &&
    !/^(?:s-|m_|run-|wt-)/i.test(rawOwner) &&
    displayWidth(rawOwner) <= 12;
  if (isRoleHandle && (rawTitle.length === 0 || displayWidth(rawTitle) > 12)) {
    return rawOwner;
  }
  return agyFitTitle(rawTitle, Math.min(AGY_MULTILINE_TITLE_MAX, 14));
}

function agyChildCell(node: ProgressNode, ascii: boolean, color: boolean): AgyStyledCell {
  const title = agyChildLabel(node);
  const ticksRaw = node.toolCalls ?? node.rounds;
  const ticks =
    ticksRaw !== undefined && Number.isFinite(ticksRaw) ? Math.max(0, Math.trunc(ticksRaw)) : undefined;
  const b = agyNewLine();
  if (title.length > 0) {
    agyAddPart(b, color, title, node.state === "waiting" || node.state === "skipped" ? ANSI_DIM : undefined);
  }
  if (ticks !== undefined && ticks > 0) {
    const bar = brailleToolBar(ticks, {
      width: AGY_MULTILINE_CHILD_BAR_WIDTH,
      ascii,
      style: "waterline",
      done: node.state === "done",
      ...(node.estimatedCalls === undefined ? {} : { estimate: node.estimatedCalls }),
    });
    if (b.plain.length > 0) agyAddPart(b, color, " ", undefined);
    agyAddPart(b, color, bar, agyChildBarColor(node.state));
  }
  const mark = agyChildMark(node.state);
  if (mark !== undefined) {
    if (b.plain.length > 0) agyAddPart(b, color, " ", undefined);
    agyAddPart(b, color, mark.text, mark.sgr);
  } else if (node.state === "active" && (ticks === undefined || ticks <= 0)) {
    if (b.plain.length > 0) agyAddPart(b, color, " ", undefined);
    agyAddPart(b, color, "▶", ANSI_BLUE);
  }
  if (b.plain.length === 0) {
    const fallback = escapeForTerminal(node.id);
    agyAddPart(b, color, fallback, ANSI_DIM);
  }
  return { plain: b.plain, styled: b.styled };
}

function agyFitChildCells(cells: readonly AgyStyledCell[], maxWidth: number, color: boolean): AgyStyledCell {
  if (maxWidth <= 0 || cells.length === 0) return { plain: "", styled: "" };
  const kept: AgyStyledCell[] = [];
  let used = 0;
  for (const cell of cells) {
    const sepWidth = kept.length === 0 ? 0 : 2;
    const cellWidth = displayWidth(cell.plain);
    if (used + sepWidth + cellWidth > maxWidth) break;
    kept.push(cell);
    used += sepWidth + cellWidth;
  }
  let omitted = cells.length - kept.length;
  if (omitted <= 0) {
    return {
      plain: kept.map((c) => c.plain).join("  "),
      styled: kept.map((c) => c.styled).join("  "),
    };
  }
  let badge = "+" + String(omitted);
  while (kept.length > 0 && displayWidth(kept.map((c) => c.plain).join("  ")) + 2 + displayWidth(badge) > maxWidth) {
    kept.pop();
    omitted += 1;
    badge = "+" + String(omitted);
  }
  if (kept.length === 0) {
    const clipped = truncateToWidth(badge, Math.max(1, maxWidth));
    return { plain: clipped, styled: color ? `${ANSI_DIM}${clipped}${ANSI_RESET}` : clipped };
  }
  const badgeStyled = color ? `${ANSI_DIM}${badge}${ANSI_RESET}` : badge;
  return {
    plain: kept.map((c) => c.plain).join("  ") + "  " + badge,
    styled: kept.map((c) => c.styled).join("  ") + "  " + badgeStyled,
  };
}

function agyRenderStandaloneLine(
  activity: ProgressActivity,
  width: number,
  color: boolean,
  ascii: boolean,
  now?: number,
): AgyLineBuilder {
  const progress = activity.progress;
  const calls = agyProgressToolCalls(progress);
  const rounds = activityRoundCount(progress);
  const suffix = UNIT_SUFFIX[progress.unit] ?? "u";
  const ticks = calls > 0 ? calls : rounds > 0 ? rounds : (progress.done ?? 0);
  const estimate = progress.estimatedCalls ?? progress.estimatedRounds;
  const bar = brailleToolBar(ticks, {
    width: AGY_STATUSLINE_BAR_WIDTH,
    ascii,
    style: "waterline",
    done: agyProgressDone(progress),
    ...(estimate === undefined ? {} : { estimate }),
  });
  const countText =
    progress.toolCalls !== undefined && progress.toolCalls > 0
      ? agyFormatCalls(progress.toolCalls)
      : calls > 0
        ? agyFormatCalls(calls)
        : rounds > 0
          ? String(rounds) + suffix
          : agyFormatCalls(ticks);
  const metaParts: string[] = [];
  const elapsed = agyElapsedLabel([activity], now);
  if (elapsed !== undefined) metaParts.push(elapsed);
  const workers = activeWorkerCount(activity.item);
  if (workers !== undefined && workers > 0) metaParts.push(String(workers) + "w");
  if (progress.done !== undefined && progress.total !== undefined && progress.total > 0) {
    metaParts.push(String(progress.done) + "/" + String(progress.total));
  }
  const meta = metaParts.join(" · ");
  const prefix = "⚡ ";
  const middle = " " + bar + " ";
  const tail = countText + (meta.length > 0 ? " · " + meta : "");
  const available = Math.max(1, width - displayWidth(prefix) - displayWidth(middle) - displayWidth(tail));
  const label = agyFitTitle(activity.label, available);
  const builder = agyNewLine();
  agyAddPart(builder, color, prefix, ANSI_BOLD_CYAN);
  agyAddPart(builder, color, label, ANSI_BOLD_CYAN);
  agyAddPart(builder, color, " ", undefined);
  agyAddPart(builder, color, bar, ANSI_CYAN);
  agyAddPart(builder, color, " ", undefined);
  agyAddPart(builder, color, tail, ANSI_DIM);
  return builder;
}

function agyRenderRunLine(
  activity: ProgressActivity,
  width: number,
  color: boolean,
  ascii: boolean,
  now?: number,
): AgyLineBuilder {
  const progress = activity.progress;
  const totals = agyPhaseTotals(progress);
  const phasePlain = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_PHASE_BAR_WIDTH, {
    ascii,
    color: false,
  });
  const phaseStyled = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_PHASE_BAR_WIDTH, {
    ascii,
    color,
  });
  const totalFromPhases = agyPhaseTotal(totals);
  const done = progress.done ?? totals.completed;
  const total = progress.total ?? (totalFromPhases > 0 ? totalFromPhases : done);
  const metaParts: string[] = [];
  const workers = activeWorkerCount(activity.item);
  if (workers !== undefined && workers > 0) metaParts.push(String(workers) + "w");
  const elapsed = agyElapsedLabel([activity], now);
  if (elapsed !== undefined) metaParts.push(elapsed);
  const calls = agyProgressToolCalls(progress);
  if (progress.toolCalls !== undefined || calls > 0) metaParts.push(agyFormatCalls(calls));
  const countsText = " " + String(done) + "/" + String(total);
  const metaText = metaParts.length > 0 ? " · " + metaParts.join(" · ") : "";
  const prefix = "⚡ ";
  const spacing = " ";
  const tailWidth =
    displayWidth(spacing) + displayWidth(phasePlain) + displayWidth(countsText) + displayWidth(metaText);
  const available = Math.max(1, width - displayWidth(prefix) - tailWidth);
  const label = agyFitTitle(activity.label, available);
  const builder = agyNewLine();
  agyAddPart(builder, color, prefix, ANSI_BOLD_CYAN);
  agyAddPart(builder, color, label, ANSI_BOLD_CYAN);
  agyAddPart(builder, color, spacing, undefined);
  agyAddRawPart(builder, color, phasePlain, phaseStyled);
  agyAddPart(builder, color, countsText, ANSI_DIM);
  agyAddPart(builder, color, metaText, ANSI_DIM);
  return builder;
}

/**
 * Build a live-first child progress strip:
 * - Completed nodes slide left into a compact `✓N` summary pill so finished work never hides live bars
 *   (unless zero live/blocked/failed nodes remain, in which case recent done cells are shown).
 * - Active, blocked, and failed nodes occupy the center with live colored Braille bars, ordered by
 *   urgency (failed/blocked first) and live tool-call activity.
 * - Waiting/queued nodes fold compactly into a trailing `◦M` pill (or single cell when nothing is live).
 */
function agyBuildLiveChildStrip(
  progress: ProgressSummary,
  maxWidth: number,
  ascii: boolean,
  color: boolean,
): AgyStyledCell {
  if (maxWidth <= 0) return { plain: "", styled: "" };
  const nodes = agyChildNodes(progress);
  if (nodes.length === 0) return { plain: "", styled: "" };

  const doneNodes: ProgressNode[] = [];
  const liveNodes: ProgressNode[] = [];
  const waitingNodes: ProgressNode[] = [];
  for (const node of nodes) {
    if (node.state === "done") doneNodes.push(node);
    else if (node.state === "active" || node.state === "blocked" || node.state === "failed") liveNodes.push(node);
    else waitingNodes.push(node);
  }

  const urgencyRank = (state: ProgressNode["state"]): number =>
    state === "failed" ? 0 : state === "blocked" ? 1 : 2;
  liveNodes.sort((a, b) => {
    const ra = urgencyRank(a.state);
    const rb = urgencyRank(b.state);
    if (ra !== rb) return ra - rb;
    return (b.toolCalls ?? b.rounds ?? 0) - (a.toolCalls ?? a.rounds ?? 0);
  });

  const parts: AgyStyledCell[] = [];
  let budget = maxWidth;

  const pushFixed = (plain: string, sgr: string): boolean => {
    const sepW = parts.length > 0 ? 2 : 0;
    const w = displayWidth(plain);
    if (sepW + w > budget) return false;
    parts.push({ plain, styled: color ? `${sgr}${plain}${ANSI_RESET}` : plain });
    budget -= sepW + w;
    return true;
  };

  // Completed nodes slide to the left as a compact `✓N` pill when live work is running.
  if (doneNodes.length > 0 && liveNodes.length > 0) {
    pushFixed("✓" + String(doneNodes.length), ANSI_GREEN);
  }

  // Reserve space for trailing waiting pill `◦M` when live work is present.
  const waitingPill =
    waitingNodes.length > 0 && liveNodes.length > 0
      ? {
          plain: "◦" + String(waitingNodes.length),
          styled: color ? `${ANSI_DIM}◦${String(waitingNodes.length)}${ANSI_RESET}` : "◦" + String(waitingNodes.length),
        }
      : undefined;
  const reserveWaiting = waitingPill !== undefined ? displayWidth(waitingPill.plain) + 2 : 0;

  const focusNodes =
    liveNodes.length > 0
      ? liveNodes
      : doneNodes.length > 0
        ? [...doneNodes, ...waitingNodes]
        : waitingNodes;
  const focusCells = focusNodes.map((node) => agyChildCell(node, ascii, color));
  const sepBeforeFocus = parts.length > 0 ? 2 : 0;
  const focusBudget = Math.max(0, budget - sepBeforeFocus - reserveWaiting);
  const fittedFocus = agyFitChildCells(focusCells, focusBudget, color);
  if (fittedFocus.plain.length > 0) {
    parts.push(fittedFocus);
    budget = Math.max(0, budget - sepBeforeFocus - displayWidth(fittedFocus.plain));
  }

  if (waitingPill !== undefined && displayWidth(waitingPill.plain) + (parts.length > 0 ? 2 : 0) <= budget) {
    parts.push(waitingPill);
  }

  return {
    plain: parts.map((p) => p.plain).join("  "),
    styled: parts.map((p) => p.styled).join("  "),
  };
}

function agyRenderChildrenLine(
  activity: ProgressActivity,
  width: number,
  color: boolean,
  ascii: boolean,
): AgyLineBuilder {
  const fitted = agyBuildLiveChildStrip(activity.progress, Math.max(1, width - 3), ascii, color);
  const builder = agyNewLine();
  if (fitted.plain.length > 0) {
    agyAddRawPart(builder, color, "   " + fitted.plain, "   " + fitted.styled);
  }
  return builder;
}

function agyRenderSummaryLine(
  activities: readonly ProgressActivity[],
  width: number,
  color: boolean,
  ascii: boolean,
  pinned?: ProgressActivity,
  now?: number,
  hiddenCount = 0,
): AgyLineBuilder {
  const totals = agyEmptyPhaseTotals();
  let totalCalls = 0;
  for (const activity of activities) {
    const phase = agyPhaseTotals(activity.progress);
    if (phase.attention === 0 && phase.failed === 0 && activity.item.severity === "urgent") {
      phase.attention = 1;
    }
    agyAddPhaseTotals(totals, phase);
    totalCalls += agyProgressToolCalls(activity.progress);
  }
  const phasePlain = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_PHASE_BAR_WIDTH, {
    ascii,
    color: false,
  });
  const phaseStyled = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_PHASE_BAR_WIDTH, {
    ascii,
    color,
  });
  const builder = agyNewLine();
  agyAddPart(builder, color, "⚡ ", ANSI_BOLD_CYAN);
  agyAddPart(builder, color, String(activities.length), ANSI_BOLD_CYAN);
  agyAddPart(builder, color, " ", undefined);
  agyAddRawPart(builder, color, phasePlain, phaseStyled);
  agyAddPart(builder, color, " (", undefined);
  agyAddPart(builder, color, "✓" + String(totals.completed), ANSI_GREEN);
  agyAddPart(builder, color, " ▶" + String(totals.working), ANSI_BLUE);
  agyAddPart(builder, color, " ◦" + String(totals.waiting), ANSI_DIM);
  if (totals.attention > 0) {
    agyAddPart(builder, color, " ", undefined);
    agyAddPart(builder, color, "!" + String(totals.attention), ANSI_YELLOW);
  }
  if (totals.failed > 0) {
    agyAddPart(builder, color, " ", undefined);
    agyAddPart(builder, color, "✗" + String(totals.failed), ANSI_RED);
  }
  const elapsed = agyElapsedLabel(activities, now);
  const hiddenSuffix = hiddenCount > 0 ? " · +" + String(hiddenCount) : "";
  const summaryTail =
    (elapsed !== undefined ? ") · " + elapsed + " · " : ") · ") + agyFormatCalls(totalCalls) + hiddenSuffix;
  agyAddPart(builder, color, summaryTail, ANSI_DIM);
  if (pinned !== undefined) {
    const { bar, countText } = agySessionBarParts(pinned, ascii);
    const tailPlain = "  │  Session " + bar + " " + countText;
    if (displayWidth(builder.plain) + displayWidth(tailPlain) <= width) {
      agyAddPart(builder, color, "  │  ", ANSI_DIM);
      agyAddPart(builder, color, "Session ", ANSI_BOLD_CYAN);
      agyAddPart(builder, color, bar, ANSI_CYAN);
      agyAddPart(builder, color, " " + countText, ANSI_DIM);
    }
  }
  return builder;
}

function agyRenderActivityRow(
  activity: ProgressActivity,
  width: number,
  color: boolean,
  ascii: boolean,
  badgeColumnWidth?: number,
): AgyLineBuilder {
  const prefix = "   ↳ ";
  const hasChildren = agyHasNestedChildren(activity);
  const rawBadge = agyCompactBadge(activity.label, AGY_MULTILINE_BADGE_MAX);
  const padCols =
    badgeColumnWidth !== undefined && badgeColumnWidth > displayWidth(rawBadge)
      ? Math.min(AGY_MULTILINE_BADGE_MAX, badgeColumnWidth) - displayWidth(rawBadge)
      : 0;
  const paddedBadge = rawBadge + " ".repeat(Math.max(0, padCols));

  if (!hasChildren) {
    const { bar, countText } = agySessionBarParts(activity, ascii);
    const tail = " " + bar + " " + countText;
    const avail = Math.max(1, width - displayWidth(prefix) - displayWidth(tail));
    const badge = displayWidth(paddedBadge) <= avail ? paddedBadge : agyCompactBadge(activity.label, avail);
    const builder = agyNewLine();
    agyAddPart(builder, color, prefix, ANSI_DIM);
    agyAddPart(builder, color, badge, ANSI_BOLD_CYAN);
    agyAddPart(builder, color, " ", undefined);
    agyAddPart(builder, color, bar, ANSI_CYAN);
    agyAddPart(builder, color, " " + countText, ANSI_DIM);
    return builder;
  }

  const totals = agyPhaseTotals(activity.progress);
  const phasePlain = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_MINI_BAR_WIDTH, {
    ascii,
    color: false,
  });
  const phaseStyled = phaseSegmentedBar(agyPhaseTuple(totals), AGY_MULTILINE_MINI_BAR_WIDTH, {
    ascii,
    color,
  });
  const totalFromPhases = agyPhaseTotal(totals);
  const done = activity.progress.done ?? totals.completed;
  const total = activity.progress.total ?? (totalFromPhases > 0 ? totalFromPhases : done);
  const afterBadge = " " + phasePlain + " " + String(done) + "/" + String(total);
  const titleBudget = Math.max(1, width - displayWidth(prefix) - displayWidth(afterBadge) - 10);
  const badge =
    displayWidth(paddedBadge) <= titleBudget ? paddedBadge : agyCompactBadge(activity.label, titleBudget);
  const baseWidth = displayWidth(prefix) + displayWidth(badge) + displayWidth(afterBadge);
  const fittedChildren = agyBuildLiveChildStrip(
    activity.progress,
    Math.max(0, width - baseWidth - 2),
    ascii,
    color,
  );
  const builder = agyNewLine();
  agyAddPart(builder, color, prefix, ANSI_DIM);
  agyAddPart(builder, color, badge, ANSI_BOLD_CYAN);
  agyAddPart(builder, color, " ", undefined);
  agyAddRawPart(builder, color, phasePlain, phaseStyled);
  agyAddPart(builder, color, " " + String(done) + "/" + String(total), ANSI_DIM);
  if (fittedChildren.plain.length > 0) {
    agyAddRawPart(builder, color, "  " + fittedChildren.plain, "  " + fittedChildren.styled);
  }
  return builder;
}

function agySessionBarParts(
  activity: ProgressActivity,
  ascii: boolean,
): { readonly bar: string; readonly countText: string } {
  const progress = activity.progress;
  const calls = agyProgressToolCalls(progress);
  const rounds = activityRoundCount(progress);
  const suffix = UNIT_SUFFIX[progress.unit] ?? "u";
  const ticks = calls > 0 ? calls : rounds > 0 ? rounds : (progress.done ?? 0);
  const estimate = progress.estimatedCalls ?? progress.estimatedRounds;
  const bar = brailleToolBar(ticks, {
    width: AGY_STATUSLINE_BAR_WIDTH,
    ascii,
    style: "waterline",
    done: agyProgressDone(progress),
    ...(estimate === undefined ? {} : { estimate }),
  });
  const countText = calls > 0 ? agyFormatCalls(calls) : String(rounds) + suffix;
  return { bar, countText };
}

function agyRenderSessionLine(
  activity: ProgressActivity,
  width: number,
  color: boolean,
  ascii: boolean,
): AgyLineBuilder {
  const { bar, countText } = agySessionBarParts(activity, ascii);
  const fixed = "   ↳ Session " + bar + " " + countText + " · ";
  const available = Math.max(1, width - displayWidth(fixed));
  const label = agyFitTitle(activity.label, available);
  const builder = agyNewLine();
  agyAddPart(builder, color, "   ", undefined);
  agyAddPart(builder, color, "↳ ", ANSI_DIM);
  agyAddPart(builder, color, "Session ", ANSI_BOLD_CYAN);
  agyAddPart(builder, color, bar, ANSI_CYAN);
  agyAddPart(builder, color, " " + countText, ANSI_DIM);
  agyAddPart(builder, color, " · " + label, ANSI_DIM);
  return builder;
}

function agyCwdMatchesRoot(item: Item, cwd: string): boolean {
  if (item.root === undefined || item.root.length === 0) return false;
  const normalize = (value: string): string => value.replace(/\/+$/, "");
  const a = normalize(cwd);
  const b = normalize(item.root);
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function agyFindPinnedSession(
  doc: GlanceDoc,
  selected: readonly ProgressActivity[],
  primary: ProgressActivity,
  opts: RenderAgyStatuslineMultilineOptions,
): ProgressActivity | undefined {
  const stdin = opts.stdin;
  const focusRaw = opts.focus?.trim();
  const focus = focusRaw !== undefined && focusRaw.length > 0 ? focusRaw : undefined;
  const orderedIds: string[] = [];
  for (const raw of [opts.currentSessionId, stdin?.conversationId, stdin?.sessionId]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !orderedIds.includes(trimmed)) orderedIds.push(trimmed);
  }
  const cwdRaw = opts.currentCwd ?? stdin?.cwd;
  const cwd = typeof cwdRaw === "string" && cwdRaw.trim().length > 0 ? cwdRaw.trim() : undefined;
  if (orderedIds.length === 0 && cwd === undefined) return undefined;
  const primaryItem = primary.item;
  const primarySessionId = sessionIdOf(primaryItem);
  const seen = new Set<Item>();
  const candidates: ProgressActivity[] = [];
  const add = (item: Item): void => {
    if (seen.has(item) || item.progress === undefined || isInactiveActivity(item) || !isSessionActivity(item)) return;
    if (isBackgroundSystemSession(item) && !(focus !== undefined && focusMatchRank(item, focus) !== undefined)) return;
    if (item === primaryItem) return;
    const candidateSession = sessionIdOf(item);
    if (primarySessionId !== undefined && candidateSession === primarySessionId) return;
    seen.add(item);
    candidates.push({ item, label: activityLabel(item), progress: item.progress });
  };
  for (const section of doc.sections) {
    if (section.status === "unavailable") continue;
    for (const item of section.items) add(item);
  }
  for (const activity of selected) add(activity.item);
  const matchesId = (candidate: ProgressActivity, id: string): boolean => {
    const sessionId = sessionIdOf(candidate.item);
    const subject = subjectIdOf(candidate.item);
    return (
      sessionId === id ||
      subject === id ||
      candidate.item.session === id ||
      candidate.item.id === "session/" + id ||
      candidate.item.id === "session-tree/" + id
    );
  };
  for (const id of orderedIds) {
    if (matchesId(primary, id)) return undefined;
    for (const candidate of candidates) {
      if (matchesId(candidate, id)) return candidate;
    }
  }
  if (cwd !== undefined) {
    for (const candidate of candidates) {
      if (agyCwdMatchesRoot(candidate.item, cwd)) return candidate;
    }
  }
  return undefined;
}

/**
 * Render the adaptive 0-2 line agy status layout.
 *
 * - 0 active activities -> `[]`
 * - 1 standalone activity -> 1 line (Braille tool bar, never a redundant overall bar)
 * - 1 swarm/run with nested children -> 2 lines (phase-segmented run bar + child cells)
 * - 2+ activities or a pinned current session -> 2 lines (summary with an optional
 *   whole inline `│ Session [...]` tail when it fits, plus the focused active row)
 */
export function renderAgyStatuslineMultiline(
  doc: GlanceDoc | null,
  opts: RenderAgyStatuslineMultilineOptions = {},
): string[] {
  if (doc === null) return [];
  const rawWidth = opts.width ?? opts.stdin?.terminalWidth ?? AGY_MULTILINE_DEFAULT_WIDTH;
  const width = Number.isFinite(rawWidth)
    ? Math.max(1, Math.min(400, Math.floor(rawWidth)))
    : AGY_MULTILINE_DEFAULT_WIDTH;
  const ascii = opts.ascii === true;
  const color = opts.color === true;
  const focus = opts.focus?.trim();
  let activities = selectProgressActivities(doc, focus !== undefined && focus.length > 0 ? { focus } : {});
  const missionFilter = opts.mission?.trim();
  if (missionFilter !== undefined && missionFilter.length > 0) {
    const matches = activities.filter((activity) => activityMatchesMission(activity.item, missionFilter));
    if (matches.length > 0) {
      activities = matches;
    } else if (focus === undefined || focus.length === 0) {
      const direct = selectProgressActivities(doc, { focus: missionFilter });
      const directMatches = direct.filter((activity) => activityMatchesMission(activity.item, missionFilter));
      activities = directMatches.length > 0 ? directMatches : direct;
    } else {
      activities = [];
    }
  }
  if (activities.length === 0) return [];

  const primary = activities.find((a) => agyHasNestedChildren(a))
    ?? activities.find((a) => isMissionActivity(a.item) || isRunActivity(a.item))
    ?? activities[0]!;
  const pinned = agyFindPinnedSession(doc, activities, primary, opts);
  const hasNested = agyHasNestedChildren(primary);
  const useMultiLayout = activities.length >= 2 || pinned !== undefined;

  if (opts.row === "session") {
    if (pinned === undefined) return [];
    const text = agyFinalizeLine(agyRenderSessionLine(pinned, width, color, ascii), color, width);
    return text.length > 0 ? [text] : [];
  }

  const tagged: Array<{ row: AgyStatuslineRow; builder: AgyLineBuilder }> = [];
  if (!useMultiLayout) {
    if (hasNested) {
      tagged.push({ row: "summary", builder: agyRenderRunLine(primary, width, color, ascii, doc.asOf) });
      const children = agyRenderChildrenLine(primary, width, color, ascii);
      if (children.plain.length > 0) tagged.push({ row: "active", builder: children });
    } else {
      tagged.push({ row: "active", builder: agyRenderStandaloneLine(primary, width, color, ascii, doc.asOf) });
    }
  } else {
    const pinnedId = pinned !== undefined ? sessionIdOf(pinned.item) : undefined;
    const rowActivities = activities.filter((a) => {
      if (pinned === undefined) return true;
      if (a.item === pinned.item) return false;
      const sid = sessionIdOf(a.item);
      return pinnedId === undefined || sid !== pinnedId;
    });
    const orderedRows = [
      ...rowActivities.filter((a) => agyHasNestedChildren(a)),
      ...rowActivities.filter((a) => !agyHasNestedChildren(a)),
    ];
    const visibleRows = orderedRows.slice(0, AGY_MULTILINE_MAX_ACTIVE_ROWS);
    const hiddenCount = Math.max(0, orderedRows.length - visibleRows.length);
    const badgeColWidth = visibleRows.reduce(
      (max, act) => Math.max(max, displayWidth(agyCompactBadge(act.label, AGY_MULTILINE_BADGE_MAX))),
      0,
    );
    tagged.push({
      row: "summary",
      builder: agyRenderSummaryLine(activities, width, color, ascii, pinned, doc.asOf, hiddenCount),
    });
    for (const act of visibleRows) {
      tagged.push({
        row: "active",
        builder: agyRenderActivityRow(act, width, color, ascii, badgeColWidth),
      });
    }
  }

  const wanted = opts.row === undefined ? tagged : tagged.filter((entry) => entry.row === opts.row);
  const lines: string[] = [];
  for (const entry of wanted) {
    const text = agyFinalizeLine(entry.builder, color, width);
    if (text.length > 0) lines.push(text);
  }
  return lines.slice(0, 1 + AGY_MULTILINE_MAX_ACTIVE_ROWS);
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
