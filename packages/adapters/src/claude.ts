/**
 * claude.ts — Claude Code `statusLine` stdin parser and width-aware single-line renderer.
 *
 * Pure zero-Zod module (Astra §2.10):
 * - Reads Claude Code's stdin JSON (`workspace.current_dir`, `workspace.project_dir`,
 *   `worktree.path`, `cwd`, `session_id`, `context_window.used_percentage`, `cost`, `rate_limits`).
 * - Resolves `(ScopeHint, ambient)` prioritizing the active git worktree path.
 * - Keeps local harness ambient stats separate from Niwa session spend (never summed together!).
 * - Never throws on empty, partial, or malformed stdin; returns graceful empty output on error.
 */

import type { GlanceDoc, ScopeHint } from "@niwa-labs/surface/contract";

import { escapeForTerminal, formatGlanceSingleLine, truncateToWidth } from "./shell.ts";

/** Local ambient metrics supplied by Claude Code's statusLine stdin (never written to Niwa journal). */
export interface ClaudeAmbient {
  readonly contextUsedPct?: number;
  readonly costUsd?: number;
  readonly fiveHourUsedPct?: number;
  readonly fiveHourResetsAt?: number;
  readonly sevenDayUsedPct?: number;
  readonly sevenDayResetsAt?: number;
  readonly modelName?: string;
  readonly worktreeBranch?: string;
  readonly worktreePath?: string;
  readonly projectDir?: string;
  readonly externalSessionId?: string;
}

export interface ParsedClaudeStatusline {
  readonly valid: boolean;
  readonly scope: ScopeHint;
  readonly ambient: ClaudeAmbient;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\u0000-\u001f\u007f-\u009f]/;

function safePath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 1024 || UNSAFE_PATH_RE.test(trimmed)) return undefined;
  return trimmed;
}

function safeFiniteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
}

function safeString(value: unknown, maxLen = 128): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = escapeForTerminal(value);
  if (cleaned.length === 0) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Parse Claude Code's statusLine stdin JSON into `(ScopeHint, ClaudeAmbient)`.
 *
 * Priority for scope `cwd`:
 *   1. `worktree.path` (active worktree takes priority per Astra §2.10)
 *   2. `workspace.current_dir`
 *   3. `workspace.project_dir`
 *   4. `cwd`
 *
 * External `session_id` is stored on `ambient.externalSessionId` rather than assumed to be a
 * verified Niwa `s-...` session ID (parallel chats in the same cwd must not be conflated).
 */
export function parseClaudeStatuslineStdin(raw: string): ParsedClaudeStatusline {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: false, scope: {}, ambient: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { valid: false, scope: {}, ambient: {} };
  }
  if (!isObject(parsed)) {
    return { valid: false, scope: {}, ambient: {} };
  }

  const workspace = isObject(parsed["workspace"]) ? parsed["workspace"] : undefined;
  const worktree = isObject(parsed["worktree"]) ? parsed["worktree"] : undefined;
  const contextWindow = isObject(parsed["context_window"]) ? parsed["context_window"] : undefined;
  const cost = isObject(parsed["cost"]) ? parsed["cost"] : undefined;
  const rateLimits = isObject(parsed["rate_limits"]) ? parsed["rate_limits"] : undefined;
  const fiveHour = rateLimits && isObject(rateLimits["five_hour"]) ? rateLimits["five_hour"] : undefined;
  const sevenDay = rateLimits && isObject(rateLimits["seven_day"]) ? rateLimits["seven_day"] : undefined;
  const model = isObject(parsed["model"]) ? parsed["model"] : undefined;

  const worktreePath = safePath(worktree?.["path"]);
  const currentDir = safePath(workspace?.["current_dir"]);
  const projectDir = safePath(workspace?.["project_dir"]);
  const topCwd = safePath(parsed["cwd"]);

  const resolvedCwd = worktreePath ?? currentDir ?? projectDir ?? topCwd;
  const externalSessionId = safeString(parsed["session_id"], 128);
  const worktreeBranch = safeString(worktree?.["branch"], 128);
  const modelName = safeString(model?.["display_name"] ?? model?.["id"], 64);

  const rawCtxPct = safeFiniteNumber(contextWindow?.["used_percentage"]);
  const contextUsedPct =
    rawCtxPct !== undefined ? Math.min(100, Math.max(0, Math.round(rawCtxPct))) : undefined;

  const rawCostUsd = safeFiniteNumber(cost?.["total_cost_usd"]);
  const costUsd = rawCostUsd !== undefined && rawCostUsd >= 0 ? rawCostUsd : undefined;

  const rawFivePct = safeFiniteNumber(fiveHour?.["used_percentage"]);
  const fiveHourUsedPct =
    rawFivePct !== undefined ? Math.min(100, Math.max(0, Math.round(rawFivePct))) : undefined;
  const fiveHourResetsAt = safeFiniteNumber(fiveHour?.["resets_at"]);

  const rawSevenPct = safeFiniteNumber(sevenDay?.["used_percentage"]);
  const sevenDayUsedPct =
    rawSevenPct !== undefined ? Math.min(100, Math.max(0, Math.round(rawSevenPct))) : undefined;
  const sevenDayResetsAt = safeFiniteNumber(sevenDay?.["resets_at"]);

  const scope: ScopeHint = {
    ...(resolvedCwd === undefined ? {} : { cwd: resolvedCwd }),
  };

  const ambient: ClaudeAmbient = {
    ...(contextUsedPct === undefined ? {} : { contextUsedPct }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(fiveHourUsedPct === undefined ? {} : { fiveHourUsedPct }),
    ...(fiveHourResetsAt === undefined ? {} : { fiveHourResetsAt }),
    ...(sevenDayUsedPct === undefined ? {} : { sevenDayUsedPct }),
    ...(sevenDayResetsAt === undefined ? {} : { sevenDayResetsAt }),
    ...(modelName === undefined ? {} : { modelName }),
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(projectDir === undefined ? {} : { projectDir }),
    ...(externalSessionId === undefined ? {} : { externalSessionId }),
  };

  return { valid: true, scope, ambient };
}

/** Format local ambient Claude metrics as compact pills (never merged with Niwa spend). */
export function formatClaudeAmbient(ambient: ClaudeAmbient): string[] {
  const pills: string[] = [];
  if (ambient.contextUsedPct !== undefined) {
    pills.push(`ctx ${String(ambient.contextUsedPct)}%`);
  }
  if (ambient.costUsd !== undefined) {
    const formatted = ambient.costUsd < 0.01 && ambient.costUsd > 0 ? "<$0.01" : `$${ambient.costUsd.toFixed(2)}`;
    pills.push(formatted);
  }
  if (ambient.fiveHourUsedPct !== undefined) {
    pills.push(`5h ${String(ambient.fiveHourUsedPct)}%`);
  } else if (ambient.sevenDayUsedPct !== undefined) {
    pills.push(`7d ${String(ambient.sevenDayUsedPct)}%`);
  }
  return pills;
}

export interface RenderClaudeStatuslineOptions {
  readonly width?: number;
  readonly color?: boolean;
  readonly now?: number;
  /** Output from an existing user statusLine command wrapped via `--wrap`. */
  readonly wrappedPrefix?: string;
}

/**
 * Render one clean status line for Claude Code.
 *
 * When `doc` is null (host offline or timeout) and no `wrappedPrefix` is present, returns `""`
 * so the command exits 0 cleanly without polluting the status line.
 */
export function renderClaudeStatusline(
  doc: GlanceDoc | null,
  ambient: ClaudeAmbient,
  opts: RenderClaudeStatuslineOptions = {},
): string {
  const prefix = opts.wrappedPrefix ? opts.wrappedPrefix.replace(/\r?\n/g, " ").trim() : "";
  if (doc === null) {
    return opts.width !== undefined && prefix.length > 0 ? truncateToWidth(prefix, opts.width) : prefix;
  }

  const ambientSuffix = formatClaudeAmbient(ambient);
  const format = opts.color === true ? "ansi" : "plain";
  const sep = prefix.length > 0 ? " │ " : "";
  const remainingWidth =
    opts.width !== undefined ? Math.max(12, opts.width - (prefix.length > 0 ? prefix.length + sep.length : 0)) : undefined;

  const niwaPart = formatGlanceSingleLine(doc, {
    format,
    width: remainingWidth,
    color: opts.color,
    now: opts.now,
    ambientSuffix,
  });

  if (prefix.length === 0) return niwaPart;
  if (niwaPart.length === 0) return prefix;
  return `${prefix}${sep}${niwaPart}`;
}
