import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { jsonOf, timestamp } from "@niwa-labs/core";
import {
  EMPTY, LocatorSchema, NOT_SCANNED, NativeSessionIdSchema, canonicalStorageRoot, failedCoverage,
  firstMessageTitle, insertedRanges, mapWithConcurrency, openReadonlySqlite, sessionId, titleFromText, unavailableCoverage,
} from "@niwa-labs/harness";
import type {
  ChecklistItem, Coverage, HarnessId, ImageMark, InsertionOrigin, Locator, SessionFilter,
  SessionId, SessionInfo, SessionReading, SessionRecord, SessionSourceFingerprint,
} from "@niwa-labs/harness";
import { realPlace } from "@niwa-labs/sandbox";

import { agyHome } from "./profile.ts";
import { agyToolShape } from "./tools.ts";

export interface AgyReadingOptions {
  readonly home?: string;
}

export const AGY_RAW_SCHEMA = z.json();

const FULL_TRANSCRIPT = "transcript_full.jsonl";
const FALLBACK_TRANSCRIPT = "transcript.jsonl";
const PREFIX_BYTES = 4096;
const CHUNK_BYTES = 64 * 1024;
/**
 * Bounded prefix scan for subagent linkage during `probe()` / `list()` (at most 64 lines or
 * 64 KiB per transcript). Keeping the scan bounded preserves O(1) I/O per session when listing
 * large transcripts; subagents spawned past this prefix are not linked in listings, though
 * `read()` still emits their `nested` records at any offset.
 */
const LINEAGE_BYTES = 64 * 1024;
const LINEAGE_LINES = 64;
const INSERTION_TAGS: Readonly<Record<string, InsertionOrigin>> = {
  ADDITIONAL_METADATA: "harness",
  USER_SETTINGS_CHANGE: "harness",
  SYSTEM_MESSAGE: "harness",
  talker_agent_context: "harness",
  voice_instructions: "harness",
};

/** Remove the request envelope while retaining the insertions that follow it. */
function userText(content: string): string {
  const opening = /^\s*<USER_REQUEST>\s*/.exec(content);
  if (!opening) return content;
  const body = content.slice(opening[0].length);
  let end = body.length;
  for (const { from, to } of insertedRanges(body, INSERTION_TAGS).reverse()) {
    if (body.slice(to, end).trim()) break;
    end = from;
  }
  const request = body.slice(0, end).trimEnd();
  const closing = "</USER_REQUEST>";
  if (!request.endsWith(closing)) return content;
  const trailing = body.slice(request.length);
  return request.slice(0, -closing.length).trimEnd() + (trailing.trim() ? trailing : "");
}

interface Position {
  readonly prefixBytes: number;
  readonly hash: string;
  readonly offset: number;
  readonly sub: number;
}

function positionOf(locator: Locator): Position | undefined {
  const match = /^agy:v1:(\d+):([a-f0-9]{1,16}):(\d+):(\d+)$/.exec(locator);
  if (!match) return undefined;
  const prefixBytes = Number(match[1]);
  const offset = Number(match[3]);
  const sub = Number(match[4]);
  return prefixBytes > 0 && prefixBytes <= PREFIX_BYTES && Number.isSafeInteger(offset) && Number.isSafeInteger(sub)
    ? { prefixBytes, hash: match[2]!, offset, sub }
    : undefined;
}

function hashPrefix(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 16);
}

async function prefixOf(file: FileHandle, size: number): Promise<Buffer> {
  const bytes = Buffer.alloc(Math.min(size, PREFIX_BYTES));
  let count = 0;
  while (count < bytes.length) {
    const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
    if (bytesRead === 0) break;
    count += bytesRead;
  }
  return bytes.subarray(0, count);
}

function anchored(position: Position | undefined, prefix: Buffer, size: number): position is Position {
  return position !== undefined && position.offset < size && position.prefixBytes <= prefix.length &&
    hashPrefix(prefix.subarray(0, position.prefixBytes)).startsWith(position.hash);
}

async function atLineStart(file: FileHandle, offset: number): Promise<boolean> {
  if (offset === 0) return true;
  const previous = Buffer.alloc(1);
  const { bytesRead } = await file.read(previous, 0, 1, offset - 1);
  return bytesRead === 1 && previous[0] === 10;
}

interface Line {
  readonly text: string;
  readonly offset: number;
  readonly end: number;
  readonly terminated: boolean;
}

/** Read a snapshot by byte offset, retaining chunks only until their line is complete. */
async function* lines(file: FileHandle, size: number, start = 0): AsyncGenerator<Line> {
  let offset = start;
  let parts: Buffer[] = [];
  for (let cursor = start; cursor < size;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - cursor));
    const { bytesRead } = await file.read(chunk, 0, chunk.length, cursor);
    if (bytesRead === 0) break;
    let begin = 0;
    const bytes = chunk.subarray(0, bytesRead);
    for (let nl = bytes.indexOf(10, begin); nl >= 0; nl = bytes.indexOf(10, begin)) {
      parts.push(chunk.subarray(begin, nl));
      const end = cursor + nl + 1;
      yield { text: Buffer.concat(parts).toString("utf8"), offset, end, terminated: true };
      offset = end;
      parts = [];
      begin = nl + 1;
    }
    if (begin < bytesRead) parts.push(chunk.subarray(begin, bytesRead));
    cursor += bytesRead;
  }
  if (parts.length) {
    const tail = Buffer.concat(parts);
    yield { text: tail.toString("utf8"), offset, end: offset + tail.length, terminated: false };
  }
}

function parse(text: string): { raw: unknown; valid: boolean } {
  try {
    return { raw: JSON.parse(text), valid: true };
  } catch {
    return { raw: text, valid: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function msOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value.replace(" ", "T"));
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function imageMarks(media: unknown, at: number): ImageMark[] | undefined {
  const images = Array.isArray(media) ? media.flatMap((entry) => {
    const mime = isRecord(entry) ? entry["mime_type"] : undefined;
    return typeof mime === "string" && mime.startsWith("image/") ? [{ mime, at }] : [];
  }) : [];
  return images.length ? images : undefined;
}

function checklist(input: unknown): ChecklistItem[] | undefined {
  const steps = isRecord(input) ? input["steps"] : undefined;
  const entries = typeof steps === "string" ? parse(steps).raw : steps;
  if (!Array.isArray(entries)) return undefined;
  const items: ChecklistItem[] = [];
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry["title"] !== "string") return undefined;
    const state = entry["status"];
    if (state === "skipped" || state === "failed") continue;
    if (state !== "pending" && state !== "in_progress" && state !== "done") return undefined;
    items.push({ text: entry["title"], state: state === "in_progress" ? "active" : state });
  }
  return items;
}

/** The ids of the subagents a tool result says the session created. */
function subagentChildrenIn(text: string): string[] {
  const children: string[] = [];
  const marker = "Created the following subagent:";
  let at = 0;
  while ((at = text.indexOf(marker, at)) >= 0) {
    const tail = text.slice(at + marker.length);
    const child = /"conversationId"\s*:\s*"([0-9a-fA-F-]+)"/.exec(tail)?.[1];
    if (child !== undefined) children.push(child);
    at += marker.length;
  }
  return children;
}

type WithoutLocator<T> = T extends SessionRecord ? Omit<T, "locator" | "incomplete" | "reanchored"> : never;
type TranscriptEvent = WithoutLocator<SessionRecord>;

function* eventsOf(harness: HarnessId, raw: unknown, offset: number): Generator<TranscriptEvent> {
  const row = isRecord(raw) ? raw : {};
  const at = msOf(row["created_at"]);
  const content = typeof row["content"] === "string" ? row["content"] : "";
  const step = nonNegativeInt(row["step_index"]);
  const unknown = (metadata?: true) => ({ kind: "unknown", raw: jsonOf(raw), at, metadata } as const);

  switch (row["type"]) {
    case "USER_INPUT": {
      const text = userText(content);
      const inserted = insertedRanges(text, INSERTION_TAGS);
      yield { kind: "user", text, at, inserted, images: imageMarks(row["media"], text.length) };
      return;
    }
    case "PLANNER_RESPONSE": {
      const thinking = row["thinking"];
      let emitted = false;
      if (typeof thinking === "string" && thinking) {
        yield { kind: "thinking", text: thinking, at, redacted: false };
        emitted = true;
      }
      const calls = row["tool_calls"];
      if (Array.isArray(calls)) {
        for (const [index, call] of calls.entries()) {
          if (!isRecord(call) || typeof call["name"] !== "string" || !call["name"]) {
            yield unknown();
            emitted = true;
            continue;
          }
          const name = call["name"];
          const args = call["args"];
          const input = typeof args === "string" ? parse(args).raw : args;
          const callId = step === undefined ? `line:${offset}:${index}` : `step:${step + 1 + index}`;
          yield { kind: "tool-call", name, callId, at, ...agyToolShape(name, input), input: jsonOf(input) };
          emitted = true;
          if (name === "update_steps") {
            const items = checklist(input);
            if (items) yield { kind: "checklist", callId, items, at };
          }
        }
      }
      if (content) {
        yield { kind: "assistant", text: content, at, model: typeof row["model"] === "string" ? row["model"] : undefined };
        emitted = true;
      }
      if (!emitted) yield unknown(true);
      return;
    }
    case "GENERIC": {
      const error = row["error"];
      const output = content.replace(/^(?:(?:Created|Completed) At: [^\n]*\n)+/, "") || (error === undefined ? "" : jsonOf(error));
      const status = row["status"];
      yield {
        kind: "tool-result", callId: step === undefined ? `line:${offset}` : `step:${step}`, output, at,
        ok: (status === "DONE" || status === "RUNNING") && !error,
        images: imageMarks(row["media"], 0),
      };
      if (typeof output === "string" && output.includes("Created the following subagent:")) {
        const child = subagentChildrenIn(output)[0];
        if (child !== undefined) yield { kind: "nested", child: sessionId(harness, child), at };
      }
      return;
    }
    case "CHECKPOINT": {
      const input = nonNegativeInt(row["input_tokens"]);
      const cached = nonNegativeInt(row["cache_read_tokens"]);
      yield {
        kind: "compaction", summary: content, trigger: "auto", at,
        tokensBefore: input === undefined && cached === undefined ? undefined : (input ?? 0) + (cached ?? 0),
        tokensAfter: nonNegativeInt(row["output_tokens"]),
      };
      return;
    }
    case "SYSTEM_MESSAGE":
    case "ERROR_MESSAGE":
      yield unknown(true);
      return;
    default:
      yield unknown();
  }
}

interface Summary {
  readonly title: unknown;
  readonly workspace_uris: unknown;
  readonly last_modified_time: unknown;
}

function summaries(home: string, natives: readonly string[]): Map<string, Summary> {
  const found = new Map<string, Summary>();
  if (natives.length === 0) return found;
  try {
    const db = openReadonlySqlite(join(home, "conversation_summaries.db"));
    try {
      const query = db.query<Summary, [string]>(
        "SELECT title, workspace_uris, last_modified_time FROM conversation_summaries WHERE conversation_id = ?",
      );
      for (const native of natives) {
        const row = query.get(native);
        if (row) found.set(native, row);
      }
    } finally {
      db.close();
    }
  } catch {
    // The transcript is available even when the optional index is absent or unreadable.
  }
  return found;
}

function cwdOf(value: unknown): string | undefined {
  const uris = typeof value === "string" ? parse(value).raw : undefined;
  if (!Array.isArray(uris)) return undefined;
  for (const uri of uris) {
    if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
    try {
      return realPlace(fileURLToPath(uri));
    } catch {
      // Continue to the first local file URI.
    }
  }
  return undefined;
}

export function persistedAgyCwd(home: string, native: string): string | undefined {
  return cwdOf(summaries(home, [native]).get(native)?.workspace_uris);
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function safeNative(native: string): boolean {
  return native !== "." && native !== ".." && native.length > 0 && !/[/\\\0]/.test(native);
}

interface ScanMark {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
  readonly end: number;
  readonly last?: Locator;
}

interface LineageScan {
  readonly children: readonly string[];
}

interface LocatedSession {
  readonly path: string;
  readonly info: Stats;
}

export class AgyReading implements SessionReading {
  readonly rawSchema = AGY_RAW_SCHEMA;
  readonly #harness: HarnessId;
  readonly #home: string;
  readonly #brain: string;
  readonly #scanned = new Map<string, ScanMark>();
  readonly #lineage = new Map<string, { size: number; mtimeMs: number; scan: LineageScan }>();
  readonly #titles = new Map<string, {
    size: number;
    mtimeMs: number;
    title?: string;
    startedMs?: number;
  }>();

  constructor(harness: HarnessId, { home }: AgyReadingOptions = {}) {
    this.#harness = harness;
    this.#home = agyHome(home);
    this.#brain = join(this.#home, "brain");
  }

  storageGroup() {
    return { root: canonicalStorageRoot(this.#brain), format: "agy" };
  }

  samePosition(a: Locator, b: Locator): boolean {
    const left = positionOf(a);
    const right = positionOf(b);
    return left !== undefined && right !== undefined && left.prefixBytes === right.prefixBytes &&
      left.offset === right.offset && left.sub === right.sub &&
      (left.hash.startsWith(right.hash) || right.hash.startsWith(left.hash));
  }

  async #locate(native: string) {
    if (!safeNative(native)) return undefined;
    const logs = join(this.#brain, native, ".system_generated", "logs");
    for (const name of [FULL_TRANSCRIPT, FALLBACK_TRANSCRIPT]) {
      const path = join(logs, name);
      try {
        const info = await stat(path);
        if (!info.isFile()) throw new Error("session transcript is not a regular file");
        return { path, info };
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return undefined;
  }

  async #transcriptTitle(path: string, info: { size: number; mtimeMs: number }, id: SessionId) {
    const kept = this.#titles.get(path);
    if (kept?.size === info.size && kept.mtimeMs === info.mtimeMs) return kept;
    const first = await this.#firstLine(path);
    const raw = first && parse(first.text).raw;
    const startedMs = isRecord(raw) ? msOf(raw["created_at"]) : undefined;
    const title = await firstMessageTitle(this.read(id), undefined, INSERTION_TAGS);
    const entry = { size: info.size, mtimeMs: info.mtimeMs, title, startedMs };
    this.#titles.set(path, entry);
    return entry;
  }

  async probe(): Promise<SessionSourceFingerprint[]> {
    const entries = await readdir(this.#brain, { withFileTypes: true }).catch(() => []);
    const candidates = entries.filter((entry) => entry.isDirectory());
    const names = candidates.map(({ name }) => name);
    const index = summaries(this.#home, names);
    const { located, parentOf } = await this.#scanConnections(names);
    const probed = await mapWithConcurrency(candidates, 32, async ({ name }): Promise<SessionSourceFingerprint | null> => {
      const found = located.get(name);
      if (!found) return null;
      const { path, info } = found;
      const row = index.get(name);
      const dbTitle = typeof row?.title === "string" ? titleFromText(row.title) : undefined;
      const auxStamp = row
        ? `${typeof row.title === "string" ? row.title : ""}\u0000${typeof row.workspace_uris === "string" ? row.workspace_uris : ""}\u0000${typeof row.last_modified_time === "string" ? row.last_modified_time : ""}`
        : "";
      const native = NativeSessionIdSchema.parse(name);
      if (dbTitle !== undefined) {
        const cwd = cwdOf(row?.workspace_uris);
        const updatedMs = Math.max(info.mtimeMs, msOf(row?.last_modified_time) ?? 0);
        const startedMs = info.birthtimeMs || info.mtimeMs;
        const parentNative = parentOf.get(name);
        const parent = parentNative === undefined ? undefined : `${this.#harness} ${parentNative}`;
        return {
          native,
          sourcePath: path,
          mtimeMs: Math.trunc(info.mtimeMs),
          size: info.size,
          auxStamp,
          info: {
            id: sessionId(this.#harness, name),
            ...(cwd === undefined ? {} : { cwd }),
            ...(parent === undefined ? {} : { parent }),
            isSubagent: parentNative !== undefined,
            title: dbTitle,
            startedAt: timestamp(Math.trunc(startedMs)),
            updatedAt: timestamp(Math.trunc(updatedMs)),
          },
        };
      }
      return {
        native,
        sourcePath: path,
        mtimeMs: Math.trunc(info.mtimeMs),
        size: info.size,
        ...(auxStamp === "" ? {} : { auxStamp }),
      };
    });
    const out: SessionSourceFingerprint[] = [];
    for (const item of probed) if (item !== null) out.push(item);
    return out;
  }

  async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
    const natives = filter?.natives === undefined ? undefined : new Set(filter.natives);
    const entries = await readdir(this.#brain, { withFileTypes: true }).catch(() => []);
    const candidates = entries.filter((entry) => entry.isDirectory() && (!natives || natives.has(entry.name)));
    const names = candidates.map(({ name }) => name);
    const index = summaries(this.#home, names);
    const { located, parentOf } = await this.#scanConnections(names);
    const cwdFilter = filter?.cwd === undefined ? undefined : realPlace(filter.cwd);
    const items = await mapWithConcurrency(candidates, 24, async ({ name }): Promise<SessionInfo | null> => {
      const found = located.get(name);
      if (!found) return null;
      const { path, info } = found;
      const row = index.get(name);
      const cwd = cwdOf(row?.workspace_uris);
      if (cwdFilter !== undefined && cwd !== cwdFilter) return null;
      const updatedMs = Math.max(info.mtimeMs, msOf(row?.last_modified_time) ?? 0);
      if (filter?.since !== undefined && updatedMs < filter.since) return null;
      const id = sessionId(this.#harness, name);
      const dbTitle = typeof row?.title === "string" ? titleFromText(row.title) : undefined;
      const fallback = dbTitle === undefined
        ? await this.#transcriptTitle(path, info, id).catch(() => undefined)
        : undefined;
      const startedMs = fallback?.startedMs ?? (info.birthtimeMs || info.mtimeMs);
      const title = dbTitle ?? fallback?.title;
      const parentNative = parentOf.get(name);
      const parent = parentNative === undefined ? undefined : `${this.#harness} ${parentNative}`;
      return {
        id,
        ...(parent === undefined ? {} : { parent }),
        isSubagent: parentNative !== undefined,
        cwd, title,
        startedAt: timestamp(Math.trunc(startedMs)),
        updatedAt: timestamp(Math.trunc(updatedMs)),
      };
    });
    for (const item of items) if (item !== null) yield item;
  }

  /**
   * Locate each candidate and read the bounded head of its transcript for links to subagents it
   * created. The map of child id to parent id lets `list()` mark a child as a subagent even when
   * it has a title of its own, without reading whole transcripts.
   */
  async #scanConnections(names: readonly string[]): Promise<{
    readonly located: Map<string, LocatedSession>;
    readonly parentOf: Map<string, string>;
  }> {
    const scanned = await mapWithConcurrency(names, 24, async (name) => {
      const found = await this.#locate(name).catch(() => undefined);
      if (!found) return null;
      const scan = await this.#lineageOf(found.path, found.info).catch((): LineageScan => ({ children: [] }));
      return { name, found, scan };
    });
    const located = new Map<string, LocatedSession>();
    const parentOf = new Map<string, string>();
    for (const item of scanned) {
      if (item === null) continue;
      located.set(item.name, item.found);
      for (const child of item.scan.children) {
        if (child !== item.name && !parentOf.has(child)) parentOf.set(child, item.name);
      }
    }
    return { located, parentOf };
  }

  /** The bounded head of a transcript, kept while the file is unchanged. */
  async #lineageOf(path: string, info: { size: number; mtimeMs: number }): Promise<LineageScan> {
    const kept = this.#lineage.get(path);
    if (kept?.size === info.size && kept.mtimeMs === info.mtimeMs) return kept.scan;
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const fileInfo = await file.stat();
      if (!fileInfo.isFile()) return { children: [] };
      const children = new Set<string>();
      let scanned = 0;
      for await (const line of lines(file, fileInfo.size)) {
        scanned += 1;
        if (line.offset >= LINEAGE_BYTES || scanned > LINEAGE_LINES) break;
        const parsed = parse(line.text);
        if (!parsed.valid || !isRecord(parsed.raw)) continue;
        for (const key of ["content", "output"]) {
          const value = parsed.raw[key];
          if (typeof value !== "string") continue;
          for (const child of subagentChildrenIn(value)) children.add(child);
        }
      }
      const scan: LineageScan = { children: [...children] };
      this.#lineage.set(path, { size: info.size, mtimeMs: info.mtimeMs, scan });
      return scan;
    } finally {
      await file.close();
    }
  }

  async #firstLine(path: string, position?: Position): Promise<Line | undefined> {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile()) return undefined;
      if (position && (!anchored(position, await prefixOf(file, info.size), info.size) ||
        !await atLineStart(file, position.offset))) return undefined;
      for await (const line of lines(file, info.size, position?.offset)) return line;
      return undefined;
    } finally {
      await file.close();
    }
  }

  async *read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord> {
    if (id.harness !== this.#harness) return;
    const found = await this.#locate(id.native).catch(() => undefined);
    if (!found) return;
    const file = await open(found.path, constants.O_RDONLY | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) return;
    try {
      const info = await file.stat();
      if (!info.isFile()) return;
      const prefix = await prefixOf(file, info.size);
      const position = from === undefined ? undefined : positionOf(from);
      const anchor = anchored(position, prefix, info.size) && await atLineStart(file, position.offset)
        ? position : undefined;
      let reanchored = from !== undefined && !anchor;
      let lastWholeEnd = anchor?.offset ?? 0;
      let lastWholeLocator: Locator | undefined;
      const fullHash = hashPrefix(prefix);
      for await (const line of lines(file, info.size, anchor?.offset)) {
        if (!line.text.trim() && (line.terminated || line.end === info.size)) {
          lastWholeEnd = line.end;
          continue;
        }
        const prefixBytes = Math.min(line.end, prefix.length);
        const hash = prefixBytes === prefix.length ? fullHash : hashPrefix(prefix.subarray(0, prefixBytes));
        const { raw, valid } = parse(line.text);
        const incomplete = !line.terminated && !valid;
        let sub = 0;
        for (const event of eventsOf(this.#harness, raw, line.offset)) {
          const next = sub++;
          const locator = LocatorSchema.parse(`agy:v1:${prefixBytes}:${hash}:${line.offset}:${next}`);
          if (!incomplete) lastWholeLocator = locator;
          if (anchor && line.offset === anchor.offset && next <= anchor.sub && !incomplete) continue;
          const record = { ...event, locator, incomplete, ...(reanchored ? { reanchored: true as const } : {}) };
          reanchored = false;
          yield record;
        }
        if (!incomplete) lastWholeEnd = line.end;
      }
      this.#scanned.set(id.native, {
        path: found.path, size: info.size, mtimeMs: info.mtimeMs, ino: info.ino,
        end: lastWholeEnd, last: lastWholeLocator,
      });
    } catch (error) {
      this.#scanned.delete(id.native);
      throw error;
    } finally {
      await file.close();
    }
  }

  async raw(id: SessionId, locator: Locator): Promise<unknown> {
    if (id.harness !== this.#harness) return undefined;
    const position = positionOf(locator);
    if (!position) return undefined;
    try {
      const found = await this.#locate(id.native);
      const line = found && await this.#firstLine(found.path, position);
      return line && parse(line.text).raw;
    } catch {
      return undefined;
    }
  }

  async coverage(id: SessionId, from?: Locator): Promise<Coverage> {
    if (id.harness !== this.#harness) return unavailableCoverage("session belongs to another harness");
    try {
      const found = await this.#locate(id.native);
      if (!found) return unavailableCoverage("session transcript not found");
      const file = await open(found.path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile()) return failedCoverage("session transcript is not a regular file");
        if (info.size === 0) return EMPTY;
        const mark = this.#scanned.get(id.native);
        if (!mark || mark.path !== found.path || mark.size !== info.size || mark.mtimeMs !== info.mtimeMs ||
          mark.ino !== info.ino || mark.end < info.size) return NOT_SCANNED;
        if (from === undefined) return mark.last === undefined ? EMPTY : NOT_SCANNED;
        return mark.last && this.samePosition(mark.last, from) ? EMPTY : NOT_SCANNED;
      } finally {
        await file.close();
      }
    } catch (error) {
      return isMissing(error)
        ? unavailableCoverage("session transcript not found")
        : failedCoverage(error instanceof Error ? error.message : String(error));
    }
  }
}
