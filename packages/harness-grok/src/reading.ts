/**
 * The reading side of Grok Build (`~/.grok/sessions/<encoded-cwd>/<session-id>/`).
 *
 * Grok Build persists each session in its own directory under `$GROK_HOME/sessions/<encoded-cwd>/<id>/`:
 * - `summary.json`: session metadata (`info.id`, `info.cwd`, `created_at`, `updated_at`,
 *   `generated_title`, `session_summary`, `current_model_id`).
 * - `updates.jsonl`: append-only JSON Lines of coalesced ACP (`session/update`) and xAI extension
 *   (`_x.ai/session/update`) session events, each stamped with Unix `timestamp` (seconds).
 *
 * Locators use the `grok:v1:<prefixBytes>:<prefixHash>:<offset>:<after>` format: a prefix hash
 * detects file truncation or rewrite and reanchors cleanly, while half-written final lines are
 * surfaced as `incomplete: true` without advancing past them.
 */

import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { jsonOf, timestamp } from "@niwa-labs/core";
import {
  EMPTY,
  LocatorSchema,
  NOT_SCANNED,
  NativeSessionIdSchema,
  canonicalStorageRoot,
  failedCoverage,
  insertedRanges,
  mapWithConcurrency,
  sessionId,
  titleFromText,
  unavailableCoverage,
} from "@niwa-labs/harness";
import type {
  Coverage,
  HarnessId,
  ImageMark,
  InsertionOrigin,
  Locator,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";
import { realPlace } from "@niwa-labs/sandbox";

import { grokHome } from "./profile.ts";
import { grokToolShape } from "./tools.ts";

export interface GrokReadingOptions {
  readonly home?: string;
}

export const GROK_RAW_SCHEMA = z.json();

const LOCATOR_TAG = "grok";
const LOCATOR_VERSION = "v1";
const PREFIX_HASH_BUDGET = 4096;

const GROK_INSERTION_TAGS: Readonly<Record<string, InsertionOrigin>> = {
  "system-reminder": "harness",
  user_info: "harness",
};

const METADATA_UPDATES = new Set([
  "turn_completed",
  "available_commands_update",
  "config_option_update",
  "hook_execution",
  "hook_annotation",
  "hook_run_started",
  "retry_state",
  "auto_compact_started",
  "auto_compact_failed",
  "auto_compact_cancelled",
  "auto_continue_completed",
  "subagent_finished",
  "memory_flush_started",
  "memory_flush_completed",
  "memory_capture_activity",
  "usage_update",
  "background_tasks",
  "task_backgrounded",
  "task_completed",
  "session_recap",
  "image_dropped",
  "compaction_checkpoint",
]);

const PLAN_STATES: Readonly<Record<string, "pending" | "active" | "done">> = {
  pending: "pending",
  in_progress: "active",
  completed: "done",
};

function checklistItemsOfPlan(entries: unknown): Array<{ text: string; state: "pending" | "active" | "done" }> | undefined {
  if (!Array.isArray(entries)) return undefined;
  const items: Array<{ text: string; state: "pending" | "active" | "done" }> = [];
  for (const entry of entries) {
    if (!isRecord(entry)) return undefined;
    const content = entry["content"];
    const status = entry["status"];
    if (typeof content !== "string" || typeof status !== "string") return undefined;
    if (status === "cancelled") continue;
    const state = PLAN_STATES[status];
    if (state === undefined) return undefined;
    items.push({ text: content, state });
  }
  return items;
}

interface ParsedLocator {
  readonly prefixBytes: number;
  readonly prefixHash: string;
  readonly offset: number;
  readonly after: number;
}

interface ScannedMark {
  readonly size: number;
  readonly mtimeMs: number;
  readonly endOffset: number;
  readonly lastLocator?: Locator;
}

interface SessionLocation {
  readonly native: string;
  readonly cwdFromDir: string;
  readonly dir: string;
  readonly summaryPath: string;
  readonly updatesPath: string;
}

interface SummaryData {
  readonly id?: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly startedAt?: number;
  readonly updatedAt?: number;
  readonly model?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeCwdDir(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function msOfIso(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : Math.max(0, Math.trunc(ms));
}

function msOfTimestamp(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  // Grok writes Unix seconds (`1794443709`); guard against milliseconds (`> 1e12`).
  return value > 1e12 ? Math.trunc(value) : Math.trunc(value * 1000);
}

function hashPrefix(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

function formatLocator(prefixBytes: number, prefixHash: string, offset: number, after: number): Locator {
  return LocatorSchema.parse(`${LOCATOR_TAG}:${LOCATOR_VERSION}:${prefixBytes}:${prefixHash}:${offset}:${after}`);
}

function parseLocator(locator: Locator): ParsedLocator | undefined {
  const parts = String(locator).split(":");
  if (parts.length !== 6 || parts[0] !== LOCATOR_TAG || parts[1] !== LOCATOR_VERSION) return undefined;
  const prefixBytes = Number(parts[2]);
  const prefixHash = parts[3] ?? "";
  const offset = Number(parts[4]);
  const after = Number(parts[5]);
  if (
    !Number.isInteger(prefixBytes) ||
    prefixBytes < 0 ||
    prefixHash.length === 0 ||
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(after) ||
    after < 0
  ) {
    return undefined;
  }
  return { prefixBytes, prefixHash, offset, after };
}

async function readPrefixHash(path: string, length: number): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, 0);
    if (bytesRead < length) return undefined;
    return hashPrefix(buf.subarray(0, length));
  } finally {
    await handle.close();
  }
}

async function readSummary(path: string): Promise<SummaryData | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!isRecord(raw)) return undefined;
    const info = isRecord(raw["info"]) ? raw["info"] : undefined;
    const id = typeof info?.["id"] === "string" && info["id"].trim() !== "" ? info["id"].trim() : undefined;
    const cwd = typeof info?.["cwd"] === "string" && info["cwd"].trim() !== "" ? info["cwd"].trim() : undefined;
    const rawTitle =
      (typeof raw["generated_title"] === "string" && raw["generated_title"].trim() !== ""
        ? raw["generated_title"].trim()
        : undefined) ??
      (typeof raw["session_summary"] === "string" && raw["session_summary"].trim() !== ""
        ? raw["session_summary"].trim()
        : undefined);
    const title = rawTitle ? titleFromText(rawTitle) : undefined;
    const startedAt = msOfIso(raw["created_at"]);
    const updatedAt = msOfIso(raw["updated_at"]) ?? msOfIso(raw["last_active_at"]);
    const model =
      typeof raw["current_model_id"] === "string" && raw["current_model_id"].trim() !== ""
        ? raw["current_model_id"].trim()
        : undefined;
    return { id, cwd, title, startedAt, updatedAt, model };
  } catch {
    return undefined;
  }
}

function extractToolResultContent(update: Record<string, unknown>): {
  readonly output?: ReturnType<typeof jsonOf>;
  readonly images?: ImageMark[];
} {
  if (Object.hasOwn(update, "rawOutput") && update["rawOutput"] !== undefined) {
    return { output: jsonOf(update["rawOutput"]) };
  }
  const content = update["content"];
  if (!Array.isArray(content)) return {};
  const texts: string[] = [];
  const images: ImageMark[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const inner = item["type"] === "content" && isRecord(item["content"]) ? item["content"] : item;
    if (inner["type"] === "image") {
      const mime = typeof inner["mimeType"] === "string" && inner["mimeType"] !== "" ? inner["mimeType"] : undefined;
      images.push({ at: texts.length, ...(mime === undefined ? {} : { mime }) });
    } else if (inner["type"] === "text" && typeof inner["text"] === "string") {
      texts.push(inner["text"]);
    }
  }
  if (texts.length === 0 && images.length === 0) return {};
  return {
    output: texts.length === 1 && images.length === 0 ? texts[0] : texts,
    ...(images.length > 0 ? { images } : {}),
  };
}

function mapLine(
  harness: HarnessId,
  raw: unknown,
  locator: Locator,
  incomplete: boolean,
  defaultModel?: string,
): SessionRecord {
  if (!isRecord(raw)) {
    return { kind: "unknown", raw, locator, incomplete };
  }

  const at = msOfTimestamp(raw["timestamp"]);
  const base = {
    locator,
    incomplete,
    ...(at === undefined ? {} : { at }),
  };

  const method = typeof raw["method"] === "string" ? raw["method"] : undefined;
  const params = isRecord(raw["params"]) ? raw["params"] : undefined;
  const update = params && isRecord(params["update"]) ? params["update"] : undefined;

  if (!update || typeof update["sessionUpdate"] !== "string") {
    return { kind: "unknown", raw, ...base };
  }

  const kind = update["sessionUpdate"];
  const meta = isRecord(update["_meta"]) ? update["_meta"] : undefined;

  if (method === "session/update" || method === undefined) {
    if (kind === "user_message_chunk") {
      const content = update["content"];
      if (isRecord(content) && content["type"] === "text" && typeof content["text"] === "string") {
        const text = content["text"];
        const inserted = insertedRanges(text, GROK_INSERTION_TAGS);
        return {
          kind: "user",
          text,
          ...(inserted.length > 0 ? { inserted } : {}),
          ...base,
        };
      }
      if (isRecord(content) && content["type"] === "image") {
        const mime =
          typeof content["mimeType"] === "string" && content["mimeType"] !== ""
            ? content["mimeType"]
            : undefined;
        return {
          kind: "user",
          text: "",
          images: [{ at: 0, ...(mime === undefined ? {} : { mime }) }],
          ...base,
        };
      }
      return { kind: "unknown", raw, ...base };
    }

    if (kind === "agent_thought_chunk") {
      const content = update["content"];
      const text =
        isRecord(content) && content["type"] === "text" && typeof content["text"] === "string"
          ? content["text"]
          : "";
      return { kind: "thinking", text, redacted: text.length === 0, ...base };
    }

    if (kind === "agent_message_chunk") {
      const content = update["content"];
      if (isRecord(content) && content["type"] === "text" && typeof content["text"] === "string") {
        const model =
          (typeof meta?.["modelId"] === "string" && meta["modelId"] !== ""
            ? meta["modelId"]
            : defaultModel);
        return {
          kind: "assistant",
          text: content["text"],
          ...(model === undefined ? {} : { model }),
          ...base,
        };
      }
      return { kind: "unknown", raw, ...base };
    }

    if (kind === "tool_call") {
      const callId =
        typeof update["toolCallId"] === "string" && update["toolCallId"] !== ""
          ? update["toolCallId"]
          : undefined;
      const name =
        typeof update["title"] === "string" && update["title"].trim() !== ""
          ? update["title"].trim()
          : typeof update["name"] === "string" && update["name"].trim() !== ""
            ? update["name"].trim()
            : undefined;
      if (callId !== undefined && name !== undefined) {
        const rawInput = Object.hasOwn(update, "rawInput") ? update["rawInput"] : undefined;
        const shape = grokToolShape(name, rawInput);
        return {
          kind: "tool-call",
          callId,
          name,
          category: shape.category,
          ...(shape.target === undefined ? {} : { target: shape.target }),
          ...(shape.paths === undefined ? {} : { paths: shape.paths }),
          ...(rawInput === undefined ? {} : { input: jsonOf(rawInput) }),
          ...base,
        };
      }
      return { kind: "unknown", raw, ...base };
    }

    if (kind === "tool_call_update") {
      const status = typeof update["status"] === "string" ? update["status"] : undefined;
      const callId =
        typeof update["toolCallId"] === "string" && update["toolCallId"] !== ""
          ? update["toolCallId"]
          : undefined;
      if (callId !== undefined && (status === "completed" || status === "failed")) {
        const name =
          typeof update["title"] === "string" && update["title"].trim() !== ""
            ? update["title"].trim()
            : undefined;
        const { output, images } = extractToolResultContent(update);
        return {
          kind: "tool-result",
          callId,
          ...(name === undefined ? {} : { name }),
          ...(output === undefined ? {} : { output }),
          ok: status === "completed",
          ...(images === undefined ? {} : { images }),
          ...base,
        };
      }
      return { kind: "unknown", raw, metadata: true, ...base };
    }

    if (kind === "plan") {
      const items = checklistItemsOfPlan(update["entries"]);
      if (items !== undefined) {
        return items.length > 0
          ? { kind: "checklist", items, ...base }
          : { kind: "unknown", raw, metadata: true, ...base };
      }
      return { kind: "unknown", raw, ...base };
    }
  }

  if (method === "_x.ai/session/update" || method === "_x.ai/session_notification") {
    if (kind === "auto_compact_completed") {
      const summary =
        typeof update["summary_preview"] === "string"
          ? update["summary_preview"]
          : typeof update["summary"] === "string"
            ? update["summary"]
            : "";
      return { kind: "compaction", summary, ...base };
    }
    if (kind === "subagent_spawned") {
      const childId = update["child_session_id"];
      if (typeof childId === "string" && childId.trim() !== "") {
        return { kind: "nested", child: sessionId(harness, childId.trim()), ...base };
      }
    }
  }

  if (METADATA_UPDATES.has(kind)) {
    return { kind: "unknown", raw, metadata: true, ...base };
  }
  return { kind: "unknown", raw, ...base };
}

/** Read-only reader for Grok Build sessions persisted under `$GROK_HOME/sessions/`. */
export class GrokReading implements SessionReading {
  readonly rawSchema = GROK_RAW_SCHEMA;
  readonly #harness: HarnessId;
  readonly #sessionsRoot: string;
  readonly #scanned = new Map<string, ScannedMark>();

  constructor(harness: HarnessId, options: GrokReadingOptions = {}) {
    this.#harness = harness;
    this.#sessionsRoot = join(grokHome(options.home), "sessions");
  }

  samePosition(a: Locator, b: Locator): boolean {
    if (a === b) return true;
    const pa = parseLocator(a);
    const pb = parseLocator(b);
    if (pa === undefined || pb === undefined) return false;
    return (
      pa.prefixBytes === pb.prefixBytes &&
      pa.offset === pb.offset &&
      pa.after === pb.after &&
      (pa.prefixHash.startsWith(pb.prefixHash) || pb.prefixHash.startsWith(pa.prefixHash))
    );
  }

  storageGroup() {
    return { root: canonicalStorageRoot(this.#sessionsRoot), format: "grok" };
  }

  async #scanLocations(): Promise<SessionLocation[]> {
    let cwdDirs;
    try {
      cwdDirs = await readdir(this.#sessionsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const found: SessionLocation[] = [];
    for (const cwdDir of cwdDirs) {
      if (!cwdDir.isDirectory()) continue;
      const cwdPath = join(this.#sessionsRoot, cwdDir.name);
      const cwdFromDir = decodeCwdDir(cwdDir.name);
      let sessionDirs;
      try {
        sessionDirs = await readdir(cwdPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const sessionDir of sessionDirs) {
        if (!sessionDir.isDirectory()) continue;
        const dir = join(cwdPath, sessionDir.name);
        found.push({
          native: sessionDir.name,
          cwdFromDir,
          dir,
          summaryPath: join(dir, "summary.json"),
          updatesPath: join(dir, "updates.jsonl"),
        });
      }
    }
    return found;
  }

  async #locate(native: string): Promise<SessionLocation | undefined> {
    const locations = await this.#scanLocations();
    const matches = locations.filter((loc) => loc.native === native);
    if (matches.length === 0) return undefined;
    if (matches.length === 1) return matches[0];
    // When duplicates exist across cwds, prefer the most recently updated directory.
    let best = matches[0]!;
    let bestMtime = -1;
    for (const loc of matches) {
      const st = await stat(loc.updatesPath).catch(() => stat(loc.summaryPath).catch(() => undefined));
      const mtime = st?.mtimeMs ?? 0;
      if (mtime > bestMtime) {
        best = loc;
        bestMtime = mtime;
      }
    }
    return best;
  }

  async probe(): Promise<SessionSourceFingerprint[]> {
    const locations = await this.#scanLocations();
    const probed = await mapWithConcurrency(locations, 32, async (loc): Promise<SessionSourceFingerprint | null> => {
      const [updatesStat, summaryStat] = await Promise.all([
        stat(loc.updatesPath).catch(() => undefined),
        stat(loc.summaryPath).catch(() => undefined),
      ]);
      if (updatesStat === undefined && summaryStat === undefined) return null;
      const parsed = NativeSessionIdSchema.safeParse(loc.native);
      if (!parsed.success) return null;
      const mtimeMs = Math.max(0, Math.trunc(Math.max(updatesStat?.mtimeMs ?? 0, summaryStat?.mtimeMs ?? 0)));
      const size = (updatesStat?.size ?? 0) + (summaryStat?.size ?? 0);
      return {
        native: parsed.data,
        sourcePath: updatesStat !== undefined ? loc.updatesPath : loc.summaryPath,
        mtimeMs,
        size,
      };
    });
    const seen = new Map<string, SessionSourceFingerprint>();
    for (const item of probed) {
      if (item === null) continue;
      const prev = seen.get(item.native);
      if (prev === undefined || item.mtimeMs > prev.mtimeMs) seen.set(item.native, item);
    }
    return [...seen.values()];
  }

  async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
    const wantedNatives = filter?.natives ? new Set(filter.natives) : undefined;
    const wantedCwd = filter?.cwd === undefined ? undefined : realPlace(filter.cwd);
    const locations = await this.#scanLocations();
    const candidates = wantedNatives === undefined
      ? locations
      : locations.filter((loc) => wantedNatives.has(loc.native));
    const scanned = await mapWithConcurrency(candidates, 24, async (loc): Promise<{ native: string; info: SessionInfo } | null> => {
      const [updatesStat, summaryStat] = await Promise.all([
        stat(loc.updatesPath).catch(() => undefined),
        stat(loc.summaryPath).catch(() => undefined),
      ]);
      if (updatesStat === undefined && summaryStat === undefined) return null;

      const summary = summaryStat !== undefined ? await readSummary(loc.summaryPath) : undefined;
      const native = summary?.id ?? loc.native;
      if (wantedNatives !== undefined && !wantedNatives.has(native)) return null;

      const cwd = summary?.cwd ?? loc.cwdFromDir;
      if (wantedCwd !== undefined && realPlace(cwd) !== wantedCwd) return null;

      const updatedMs =
        summary?.updatedAt ??
        Math.max(updatesStat?.mtimeMs ?? 0, summaryStat?.mtimeMs ?? 0);
      const startedMs =
        summary?.startedAt ??
        Math.min(
          updatesStat?.birthtimeMs || updatesStat?.mtimeMs || updatedMs,
          summaryStat?.birthtimeMs || summaryStat?.mtimeMs || updatedMs,
        );

      if (filter?.since !== undefined && updatedMs < filter.since) return null;

      return {
        native,
        info: {
          id: sessionId(this.#harness, native),
          ...(summary?.title === undefined ? {} : { title: summary.title }),
          cwd,
          ...(startedMs > 0 ? { startedAt: timestamp(Math.trunc(startedMs)) } : {}),
          ...(updatedMs > 0 ? { updatedAt: timestamp(Math.trunc(updatedMs)) } : {}),
        },
      };
    });
    const seen = new Set<string>();
    for (const entry of scanned) {
      if (entry === null || seen.has(entry.native)) continue;
      seen.add(entry.native);
      yield entry.info;
    }
  }

  async *read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord> {
    if (id.harness !== this.#harness) return;
    const loc = await this.#locate(id.native);
    if (loc === undefined) return;

    let fileBytes: Buffer;
    let fileStat;
    try {
      fileStat = await stat(loc.updatesPath);
      fileBytes = await readFile(loc.updatesPath);
    } catch {
      return;
    }

    const summary = await readSummary(loc.summaryPath);
    const parsedFrom = from === undefined ? undefined : parseLocator(from);

    let startOffset = 0;
    let reanchored = false;
    if (from !== undefined) {
      if (parsedFrom === undefined || parsedFrom.prefixBytes > fileBytes.length || parsedFrom.offset > fileBytes.length) {
        reanchored = true;
      } else {
        const currentHash = hashPrefix(fileBytes.subarray(0, parsedFrom.prefixBytes));
        if (currentHash !== parsedFrom.prefixHash) {
          reanchored = true;
        } else {
          // Advance past the line referenced by `from`.
          const nl = fileBytes.indexOf(0x0a, parsedFrom.offset);
          if (nl < 0) {
            this.#scanned.set(id.native, {
              size: fileBytes.length,
              mtimeMs: fileStat.mtimeMs,
              endOffset: fileBytes.length,
              lastLocator: from,
            });
            return;
          }
          startOffset = nl + 1;
        }
      }
    }

    let offset = startOffset;
    let lastWholeEnd = startOffset;
    let lastWholeLocator: Locator | undefined = from;
    let firstEmitted = false;

    while (offset < fileBytes.length) {
      const nl = fileBytes.indexOf(0x0a, offset);
      const complete = nl >= 0;
      const end = complete ? nl : fileBytes.length;
      const lineBytes = fileBytes.subarray(offset, end);
      const text = lineBytes.toString("utf8").trim();

      if (text.length === 0) {
        if (!complete) break;
        offset = nl + 1;
        lastWholeEnd = offset;
        continue;
      }

      const prefixEnd = Math.min(complete ? nl + 1 : end, PREFIX_HASH_BUDGET);
      const prefixHash = hashPrefix(fileBytes.subarray(0, prefixEnd));
      const locator = formatLocator(prefixEnd, prefixHash, offset, 0);

      let parsed: unknown;
      let parseOk = true;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parseOk = false;
        parsed = text;
      }

      const incomplete = !complete && !parseOk;
      const baseRecord = mapLine(this.#harness, parsed, locator, incomplete, summary?.model);
      const record: SessionRecord =
        reanchored && !firstEmitted ? { ...baseRecord, reanchored: true } : baseRecord;
      firstEmitted = true;
      yield record;

      if (!complete) {
        if (parseOk) {
          lastWholeEnd = end;
          lastWholeLocator = locator;
        }
        break;
      }
      offset = nl + 1;
      lastWholeEnd = offset;
      lastWholeLocator = locator;
    }

    this.#scanned.set(id.native, {
      size: fileBytes.length,
      mtimeMs: fileStat.mtimeMs,
      endOffset: lastWholeEnd,
      ...(lastWholeLocator === undefined ? {} : { lastLocator: lastWholeLocator }),
    });
  }

  async raw(id: SessionId, locator: Locator): Promise<unknown> {
    if (id.harness !== this.#harness) return undefined;
    const loc = await this.#locate(id.native);
    if (loc === undefined) return undefined;
    const parsed = parseLocator(locator);
    if (parsed === undefined) return undefined;
    try {
      const fileBytes = await readFile(loc.updatesPath);
      if (parsed.offset >= fileBytes.length) return undefined;
      const nl = fileBytes.indexOf(0x0a, parsed.offset);
      const end = nl >= 0 ? nl : fileBytes.length;
      const text = fileBytes.subarray(parsed.offset, end).toString("utf8").trim();
      try {
        return JSON.parse(text) as unknown;
      } catch {
        return text;
      }
    } catch {
      return undefined;
    }
  }

  async coverage(id: SessionId, from?: Locator): Promise<Coverage> {
    if (id.harness !== this.#harness) return unavailableCoverage("session belongs to another harness");
    const loc = await this.#locate(id.native);
    if (loc === undefined) return unavailableCoverage("session directory not found");

    let fileStat;
    try {
      fileStat = await stat(loc.updatesPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return unavailableCoverage("session transcript file not found");
      return failedCoverage(error instanceof Error ? error.message : String(error));
    }

    // Verify the file is actually readable (catches chmod 000 / EACCES).
    try {
      const handle = await open(loc.updatesPath, "r");
      await handle.close();
    } catch (error) {
      return failedCoverage(error instanceof Error ? error.message : String(error));
    }

    const mark = this.#scanned.get(id.native);
    if (mark === undefined) {
      if (fileStat.size === 0) return EMPTY;
      return NOT_SCANNED;
    }

    if (from !== undefined) {
      const parsed = parseLocator(from);
      if (parsed === undefined) return NOT_SCANNED;
      const currentHash = await readPrefixHash(loc.updatesPath, parsed.prefixBytes).catch(() => undefined);
      if (currentHash !== parsed.prefixHash) return NOT_SCANNED;
      if (mark.lastLocator === from && mark.size === fileStat.size && mark.endOffset >= fileStat.size) {
        return EMPTY;
      }
    }

    if (mark.size === fileStat.size && mark.endOffset >= fileStat.size) {
      return EMPTY;
    }
    return NOT_SCANNED;
  }
}
