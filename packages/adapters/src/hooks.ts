/**
 * hooks.ts — zero-Zod hook adapters for `claude`, `codex`, `agy`, and `opencode`.
 *
 * Security & ergonomics invariants (Astra §2.4, §2.8, §2.10):
 * - Always return valid empty JSON (`{}`) with exit code 0 on offline, timeout, disabled
 *   placement, or error (never disrupt the user's coding session!).
 * - `SessionStart` emits a concise read-only brief <= 1 KiB UTF-8.
 * - `UserPromptSubmit` (`hook.promptSubmit`) is OFF by default and only emits when explicitly
 *   enabled by the host placement, deduplicating by `(decisionKey ?? item.id)` per chat and
 *   emitting ONLY new decision keys or severity escalations!
 * - Agent/external strings are sanitized so they never become hook instructions or markup.
 */

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { GlanceDoc, Item, ScopeHint, Severity } from "@niwa-labs/surface/contract";

import { escapeForTerminal, formatMeasure, severityTag } from "./shell.ts";

export type HookAdapter = "claude" | "codex" | "agy" | "opencode";
export type HookEvent = "session-start" | "prompt-submit";

/** Hard UTF-8 byte ceiling for `SessionStart` and `UserPromptSubmit` injected context (1 KiB). */
export const HOOK_BRIEF_MAX_BYTES = 1_024;

const SEVERITY_ORDER: Readonly<Record<Severity, number>> = {
  quiet: 0,
  info: 1,
  notice: 2,
  act: 3,
  urgent: 4,
};

// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_RE = /[\u0000-\u001f\u007f-\u009f]/;
const utf8Encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Normalize CLI adapter names (`claude-code` -> `claude`, etc.). */
export function normalizeHookAdapter(raw: string | undefined): HookAdapter | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "claude" || lower === "claude-code") return "claude";
  if (lower === "codex") return "codex";
  if (lower === "agy" || lower === "antigravity") return "agy";
  if (lower === "opencode") return "opencode";
  return undefined;
}

/** Normalize CLI event names (`SessionStart` / `session-start`, `UserPromptSubmit` / `prompt-submit`). */
export function normalizeHookEvent(raw: string | undefined): HookEvent | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "session-start" || lower === "sessionstart" || lower === "session_start") {
    return "session-start";
  }
  if (
    lower === "prompt-submit" ||
    lower === "promptsubmit" ||
    lower === "prompt_submit" ||
    lower === "userpromptsubmit" ||
    lower === "user-prompt-submit"
  ) {
    return "prompt-submit";
  }
  return undefined;
}

export interface ParsedHookInput {
  readonly scope: ScopeHint;
  /** Opaque external chat/conversation identifier used ONLY for per-chat nudge deduplication. */
  readonly chatKey?: string;
}

/** Parse hook stdin JSON safely into a `ScopeHint` and optional deduplication `chatKey`. Never throws. */
export function parseHookInput(rawStdin: string, fallbackCwd?: string): ParsedHookInput {
  const safePath = (val: unknown): string | undefined => {
    if (typeof val !== "string") return undefined;
    const trimmed = val.trim();
    if (trimmed.length === 0 || trimmed.length > 1024 || UNSAFE_PATH_RE.test(trimmed)) return undefined;
    return trimmed;
  };
  let parsed: Record<string, unknown> | undefined;
  const trimmed = rawStdin.trim();
  if (trimmed.length > 0) {
    try {
      const value = JSON.parse(trimmed);
      if (isObject(value)) parsed = value;
    } catch {
      // Malformed stdin falls back safely.
    }
  }

  const workspace = parsed && isObject(parsed["workspace"]) ? parsed["workspace"] : undefined;
  const worktree = parsed && isObject(parsed["worktree"]) ? parsed["worktree"] : undefined;
  const cwd =
    safePath(worktree?.["path"]) ??
    safePath(workspace?.["current_dir"]) ??
    safePath(workspace?.["project_dir"]) ??
    safePath(parsed?.["cwd"]) ??
    safePath(fallbackCwd);

  const rawChat =
    parsed?.["session_id"] ??
    parsed?.["sessionId"] ??
    parsed?.["conversation_id"] ??
    parsed?.["conversationId"] ??
    parsed?.["thread_id"] ??
    parsed?.["threadId"];
  const chatKey =
    typeof rawChat === "string" && rawChat.trim().length > 0
      ? escapeForTerminal(rawChat).slice(0, 128)
      : undefined;

  return {
    scope: cwd === undefined ? {} : { cwd },
    ...(chatKey === undefined ? {} : { chatKey }),
  };
}

/** Format a single sanitized brief line for one glance item. */
function formatHookItemLine(item: Item, now: number): string {
  const tag = severityTag(item.severity);
  const title = escapeForTerminal(item.title || item.short);
  const measure = item.measures[0] !== undefined ? escapeForTerminal(formatMeasure(item.measures[0], now)) : "";
  const body = measure ? `${title} (${measure})` : title;
  return `- ${tag ? `${tag} ` : ""}${body}`;
}

/** Pack sanitized item lines strictly within `maxBytes` UTF-8, dropping whole items cleanly. */
function packBriefLines(
  header: string,
  items: readonly Item[],
  now: number,
  maxBytes: number = HOOK_BRIEF_MAX_BYTES,
): string {
  if (items.length === 0) return "";
  const lines: string[] = [header];
  let included = 0;

  for (let i = 0; i < items.length; i += 1) {
    const line = formatHookItemLine(items[i]!, now);
    const remainingAfter = items.length - (i + 1);
    const tail = remainingAfter > 0 ? [`(+${String(remainingAfter)} more; run \`niwa glance\`)`] : [];
    const candidate = [...lines, line, ...tail].join("\n");
    if (utf8Bytes(candidate) > maxBytes) {
      const omitted = items.length - included;
      if (omitted > 0) {
        const footer = `(+${String(omitted)} more; run \`niwa glance\`)`;
        if (utf8Bytes([...lines, footer].join("\n")) <= maxBytes) {
          lines.push(footer);
        }
      }
      break;
    }
    lines.push(line);
    included += 1;
  }

  if (included === 0) {
    // Even the first item was too long: trim the first line cleanly to stay strictly <= maxBytes.
    const first = formatHookItemLine(items[0]!, now);
    let trimmed = first;
    while (trimmed.length > 4 && utf8Bytes(`${header}\n${trimmed}…`) > maxBytes) {
      trimmed = trimmed.slice(0, -1);
    }
    const candidate = `${header}\n${trimmed}…`;
    return utf8Bytes(candidate) <= maxBytes ? candidate : header.slice(0, maxBytes);
  }

  return lines.join("\n");
}

/**
 * Build a read-only `SessionStart` brief strictly <= 1 KiB UTF-8.
 * Returns `""` when there are no active items to report.
 */
export function buildSessionStartBrief(
  doc: GlanceDoc,
  opts: { readonly maxBytes?: number; readonly now?: number } = {},
): string {
  const maxBytes = opts.maxBytes ?? HOOK_BRIEF_MAX_BYTES;
  const now = opts.now ?? Date.now();
  const items: Item[] = [];
  for (const section of doc.sections) {
    for (const item of section.items) items.push(item);
  }
  if (items.length === 0) return "";
  const scopeLabel =
    doc.scope.kind === "project" && doc.scope.rootName
      ? escapeForTerminal(doc.scope.branch ? `${doc.scope.rootName}/${doc.scope.branch}` : doc.scope.rootName)
      : doc.scope.kind;
  const header = `[Niwa brief · ${scopeLabel} (read-only status data)]`;
  return packBriefLines(header, items, now, maxBytes);
}

/** Persisted per-chat nudge deduplication snapshot. */
export interface HookDedupState {
  readonly seen: Readonly<Record<string, Severity>>;
  readonly updatedAt: number;
}

const MAX_SEEN_KEYS = 256;

/** Compute deduplicated delta items (new `decisionKey`/`id` or increased severity) and next state. */
export function computePromptSubmitDelta(
  doc: GlanceDoc,
  previous: HookDedupState | undefined,
  opts: { readonly maxBytes?: number; readonly now?: number } = {},
): { readonly text: string; readonly deltaItems: readonly Item[]; readonly nextState: HookDedupState } {
  const now = opts.now ?? Date.now();
  const maxBytes = opts.maxBytes ?? HOOK_BRIEF_MAX_BYTES;
  const prevSeen = previous?.seen ?? {};
  const nextSeen: Record<string, Severity> = {};
  const deltaItems: Item[] = [];

  for (const section of doc.sections) {
    for (const item of section.items) {
      const key = item.decisionKey ?? item.id;
      const existingNext = nextSeen[key];
      if (existingNext === undefined || SEVERITY_ORDER[item.severity] > SEVERITY_ORDER[existingNext]) {
        nextSeen[key] = item.severity;
      }
      const prevSeverity = prevSeen[key];
      const isNew = prevSeverity === undefined;
      const escalated = prevSeverity !== undefined && SEVERITY_ORDER[item.severity] > SEVERITY_ORDER[prevSeverity];
      if (isNew || escalated) {
        deltaItems.push(item);
      }
    }
  }

  // Bound stored keys deterministically.
  const entries = Object.entries(nextSeen).slice(0, MAX_SEEN_KEYS);
  const boundedSeen = Object.fromEntries(entries) as Record<string, Severity>;
  const nextState: HookDedupState = { seen: boundedSeen, updatedAt: now };

  if (deltaItems.length === 0) {
    return { text: "", deltaItems: [], nextState };
  }

  const header = "[Niwa update (read-only status data)]";
  const text = packBriefLines(header, deltaItems, now, maxBytes);
  return { text, deltaItems, nextState };
}

function dedupStatePath(home: string, adapter: HookAdapter, chatKey: string): string {
  const hash = createHash("sha256").update(`${adapter}:${chatKey}`).digest("hex").slice(0, 24);
  return join(home, "run", "hook-state", `${hash}.json`);
}

/** Load previous per-chat nudge deduplication state (returns undefined if missing/corrupt). */
export function readHookDedupState(home: string, adapter: HookAdapter, chatKey: string): HookDedupState | undefined {
  const path = dedupStatePath(home, adapter, chatKey);
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!isObject(raw) || !isObject(raw["seen"]) || typeof raw["updatedAt"] !== "number") return undefined;
    const seen: Record<string, Severity> = {};
    for (const [k, v] of Object.entries(raw["seen"])) {
      if (v === "quiet" || v === "info" || v === "notice" || v === "act" || v === "urgent") {
        seen[k] = v;
      }
    }
    return { seen, updatedAt: raw["updatedAt"] };
  } catch {
    return undefined;
  }
}

/** Atomically write per-chat nudge deduplication state with mode 0600. */
export function writeHookDedupState(home: string, adapter: HookAdapter, chatKey: string, state: HookDedupState): void {
  const path = dedupStatePath(home, adapter, chatKey);
  const dir = join(home, "run", "hook-state");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Best-effort permissions on platforms that ignore chmod.
  }
  renameSync(tmp, path);
}

/** Format hook stdout JSON for the target harness; returns `{}` when empty/disabled/error. */
export function formatHookOutput(adapter: HookAdapter, event: HookEvent, text: string | null | undefined): string {
  const trimmed = text?.trim() ?? "";
  if (trimmed.length === 0) {
    return "{}";
  }
  const hookEventName = event === "session-start" ? "SessionStart" : "UserPromptSubmit";
  if (adapter === "claude" || adapter === "codex") {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName,
        additionalContext: trimmed,
      },
    });
  }
  return JSON.stringify({
    event: hookEventName,
    additionalContext: trimmed,
  });
}
