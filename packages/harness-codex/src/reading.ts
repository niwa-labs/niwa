/**
 * The reading side of a Codex installation.
 *
 * It works from the files: the sessions are listed and read whether or not Codex is running, and
 * nothing is copied into niwa's journal. The format is in `format.ts`, the layout in `paths.ts`.
 *
 * **What a rollout holds.** One file per session, JSONL, one record per line. Two layers live in
 * it. The conversation layer (`response_item`) is what the model was actually given and produced:
 * messages, reasoning, tool calls, tool results. The event layer (`event_msg`) is how Codex shows
 * it, and it repeats most of the conversation under its own ids. This side reads the conversation
 * layer as the record of what happened, and reads the event layer for what only it knows: that a
 * subagent was spawned, that the context was compacted. What the event layer repeats is not read
 * twice.
 *
 * **The locator.** `codex:v2:<through>:<digest>:<line>:<byte>:<after>`: the revision of the file
 * the position was taken from, the place in it, and how many of that line's records were already
 * delivered. The revision is the digest of every byte up to the end of that line (`through` of
 * them), so a file that grows keeps the locators it already gave out, and a file in which any
 * earlier byte was rewritten does not answer to them. The position is counted in the *decoded*
 * JSONL, which is the same space for a plain rollout and for a compressed one.
 *
 * **The half-written tail.** The last line of a rollout that is being written has no newline yet.
 * It is marked `incomplete`, and the reader does not move past it.
 *
 * **The compressed rollout.** Codex compresses cold rollouts itself. The same JSONL is decoded as a
 * stream, so a large archive never sits in memory.
 *
 * Ported from Strata's Codex source adapter, without its usage accounting and without its engine.
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createZstdDecompress } from "node:zlib";

import { z } from "zod";

import { jsonOf, optionalJsonOf, timestamp } from "@niwa-labs/core";
import type { Timestamp } from "@niwa-labs/core";
import type {
  HarnessId,
  Coverage,
  InsertionOrigin,
  Locator,
  NativeSessionId,
  SessionFilter,
  SessionId,
  SessionInfo,
  SessionReading,
  SessionRecord,
  SessionSourceFingerprint,
} from "@niwa-labs/harness";
import {
  EMPTY,
  LocatorSchema,
  NOT_SCANNED,
  NativeSessionIdSchema,
  TitleCache,
  canonicalStorageRoot,
  failedCoverage,
  insertedRanges,
  mapWithConcurrency,
  titleFromText,
  unavailableCoverage,
} from "@niwa-labs/harness";

import {
  argumentsOf,
  compactionSummary,
  instantOf,
  messageOf,
  outputOf,
  outcomeOf,
  parseNativeRecord,
  payloadOf,
  textsOf,
} from "./format.ts";
import type { NativeRecord } from "./format.ts";
import { baseOfArtifact, isCompressedName, nativeIdOfFileName } from "./paths.ts";
import { codexChecklist, codexToolShape } from "./tools.ts";

/** The tags Codex wraps its own insertions in, and who puts each there. */
const INSERTION_TAGS: Readonly<Record<string, InsertionOrigin>> = {
  environment_context: "harness",
  user_instructions: "harness",
  turn_aborted: "harness",
};

// Codex writes the repository instructions immediately before its environment block.
const STARTUP_INSTRUCTIONS = /^# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\r?\n<INSTRUCTIONS>\r?\n[\s\S]*?\r?\n<\/INSTRUCTIONS>$/;

export interface CodexReadingOptions {
  /** The id of the installation this side serves. */
  readonly harness: HarnessId;
  /** The home of the installation: the directory that holds `sessions`. */
  readonly home: string;
  /** The directory inside the home that holds the sessions. */
  readonly sessionsDir?: string;
}

/** A record before the reading side has put its locator in. */
type Unlocated = SessionRecord extends infer R ? (R extends unknown ? Omit<R, "locator"> : never) : never;

interface RecordBase {
  readonly at?: number;
  readonly incomplete: boolean;
}

/** A rollout file: where it is, which session it holds, and whether it is compressed. */
interface Rollout {
  readonly path: string;
  readonly native: NativeSessionId;
  readonly compressed: boolean;
}

/** One line of a rollout, with where it sits in the file. */
interface RawLine {
  /** The number of the line in the file, from one. */
  readonly line: number;
  /** The offset of the start of the line, in bytes from the start of the decoded JSONL. */
  readonly byte: number;
  /** The bytes of the line, without the newline. */
  readonly bytes: Uint8Array;
  /** `false` when the line has no newline after it: the tail of the file, maybe half written. */
  readonly complete: boolean;
  /**
   * How many bytes of the file are final by the end of this line: through the newline of a line
   * that is whole, before a line that is not.
   *
   * A line that is whole will not change, so the digest of the bytes up to its end does not
   * change either when the file grows.
   */
  readonly through: number;
  /** The SHA-256 of those `through` bytes, in hex. */
  readonly digest: string;
}

/** A locator read back. */
interface Position {
  readonly through: number;
  readonly digest: string;
  readonly line: number;
  readonly byte: number;
  readonly after: number;
}

const DIGEST_HEX_RE = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;

function digestsCompatible(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * The locator of one record: the revision it was taken from, and where it sits in it.
 *
 * The revision covers the bytes up to the end of the line the record is on, so it is the same for
 * every record of that line and does not change when the file grows after it.
 *
 * A line that is not whole has `after = 0`: it may still change, so a resume reads it again
 * instead of moving past it.
 */
function makeLocator(line: RawLine, after: number): Locator {
  // A line that is not whole may still change, so the revision covers only the bytes before it:
  // the digest then holds when the line is completed, and the tail is read again.
  const delivered = line.complete ? after : 0;
  return LocatorSchema.parse(
    `codex:v2:${line.through}:${line.digest.slice(0, 16)}:${line.line}:${line.byte}:${delivered}`,
  );
}

/** A locator that is not this side's own is refused by name. */
function decodeLocator(locator: Locator): Position {
  const parts = locator.split(":");
  const [tag, version, through, digest, line, byte, after] = parts;
  const throughBytes = Number(through);
  const lineNumber = Number(line);
  const byteOffset = Number(byte);
  const delivered = Number(after);
  if (
    parts.length !== 7 ||
    tag !== "codex" ||
    version !== "v2" ||
    digest === undefined ||
    !DIGEST_HEX_RE.test(digest) ||
    !Number.isSafeInteger(throughBytes) ||
    throughBytes < 0 ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber < 1 ||
    !Number.isSafeInteger(byteOffset) ||
    byteOffset < 0 ||
    !Number.isSafeInteger(delivered) ||
    delivered < 0
  ) {
    throw new Error(`codex: locator ${locator} is not of this side's form`);
  }
  return {
    through: throughBytes,
    digest,
    line: lineNumber,
    byte: byteOffset,
    after: delivered,
  };
}

/**
 * The lines of a rollout, one at a time, from the start.
 *
 * A plain file is read as a stream, so a large session never sits in memory. A compressed one is
 * decoded as a stream, because zstd is sequential; the offsets are in the decoded space either
 * way. The scan always starts at the beginning, because the meaning of a line depends on the ones
 * before it (the model of the turn, the name of a tool, the replayed history of a parent); a
 * resume skips what it already delivered but still reads it.
 *
 * Lines are cut on raw bytes, so the offsets and the revision hash are the bytes of the file even
 * when a line is not valid UTF-8.
 */
async function* scanLines(rollout: Rollout): AsyncGenerator<RawLine> {
  const { source, close } = openRollout(rollout);
  try {
    yield* linesOf(source);
  } finally {
    // A reader that stops early (the listing reads the head only) must not leave the file open.
    close();
  }
}

/**
 * The decoded bytes of a rollout, and the way to close it. A piped stream does not close its
 * source when it is itself closed, so both are closed by hand.
 */
function openRollout(rollout: Rollout): { source: NodeJS.ReadableStream; close: () => void } {
  const file = createReadStream(rollout.path);
  if (!rollout.compressed) return { source: file, close: () => file.destroy() };
  const decompress = createZstdDecompress();
  file.on("error", (error) => decompress.destroy(error));
  const source = file.pipe(decompress);
  return {
    source,
    close: () => {
      decompress.destroy();
      file.destroy();
    },
  };
}

/** The lines of a decoded rollout, cut on raw bytes. */
async function* linesOf(source: NodeJS.ReadableStream): AsyncGenerator<RawLine> {
  // The digest of every byte of the whole lines read so far, kept as the file is read.
  const whole = createHash("sha256");
  let through = 0;
  let carry: Buffer = Buffer.alloc(0);
  let lineStart = 0;
  let lineNo = 1;

  for await (const chunk of source) {
    const bytes = Buffer.from(chunk as Uint8Array);
    const data = carry.length === 0 ? bytes : Buffer.concat([carry, bytes]);
    let from = 0;
    for (;;) {
      const lf = data.indexOf(0x0a, from);
      if (lf < 0) break;
      const line = data.subarray(from, lf);
      whole.update(data.subarray(from, lf + 1));
      through += line.length + 1;
      yield { line: lineNo, byte: lineStart, bytes: line, complete: true, through, digest: whole.copy().digest("hex") };
      lineNo += 1;
      lineStart += line.length + 1;
      from = lf + 1;
    }
    carry = data.subarray(from);
  }
  if (carry.length > 0) {
    // The tail of a file that is being written: it has no newline yet, so it may be half written.
    yield { line: lineNo, byte: lineStart, bytes: carry, complete: false, through, digest: whole.copy().digest("hex") };
  }
}

/** A line as JSON; text that does not parse is kept as text, never an error. */
function parseLine(bytes: Uint8Array): unknown {
  const text = new TextDecoder().decode(bytes);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function metaString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function metaRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The thread fields Codex uses for a thread id, in both the rollout and app-server spellings. */
const OWN_THREAD_KEYS = ["id", "session_id", "sessionId", "thread_id", "threadId"] as const;
const PARENT_THREAD_KEYS = ["parent_thread_id", "parentThreadId", "parent_id", "parentId"] as const;
const FORK_THREAD_KEYS = ["forked_from_id", "forkedFromId", "forked_from", "forkedFrom"] as const;

function fieldString(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = metaString(record[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

function ownThreadIdOf(payload: Record<string, unknown>): string | undefined {
  return fieldString(payload, OWN_THREAD_KEYS);
}

/**
 * The lineage carried by a `session_meta` payload: a spawned subagent names its parent thread in
 * its `source` (or beside it), and a forked thread names the thread it was forked from. A
 * subagent and a fork are different things and are never conflated.
 */
function lineageOfMeta(payload: Record<string, unknown>): { parent?: string; isSubagent?: boolean } {
  const source = payload["source"];
  let sourceSubagent = false;
  let sourceParent: string | undefined;
  if (typeof source === "string") {
    const lower = source.toLowerCase();
    sourceSubagent = lower.includes("subagent") || lower.includes("sub_agent");
  } else {
    const record = metaRecord(source);
    if (record !== undefined) {
      for (const key of ["subAgent", "sub_agent", "subagent"]) {
        if (!(key in record)) continue;
        sourceSubagent = true;
        const value = metaRecord(record[key]);
        if (value === undefined) continue;
        const spawn = metaRecord(value["thread_spawn"]) ?? metaRecord(value["threadSpawn"]) ?? value;
        sourceParent = fieldString(spawn, PARENT_THREAD_KEYS) ?? sourceParent;
      }
      for (const key of ["thread_spawn", "threadSpawn"]) {
        if (!(key in record)) continue;
        sourceSubagent = true;
        const spawn = metaRecord(record[key]);
        if (spawn !== undefined) sourceParent = fieldString(spawn, PARENT_THREAD_KEYS) ?? sourceParent;
      }
    }
  }
  const threadParent = fieldString(payload, PARENT_THREAD_KEYS);
  const forkParent = fieldString(payload, FORK_THREAD_KEYS);
  const parent = threadParent ?? sourceParent ?? forkParent;
  const isSubagent = sourceSubagent || threadParent !== undefined
    ? true
    : forkParent !== undefined
      ? false
      : undefined;
  return {
    ...(parent === undefined ? {} : { parent }),
    ...(isSubagent === undefined ? {} : { isSubagent }),
  };
}

/**
 * The state of the parse of one rollout, shared by all its lines.
 *
 * These are the things the native format holds for the file as a whole: the session it belongs
 * to, the model of the current turn, the names of the tools by the id of their call, and where the
 * own history of a forked session begins.
 */
interface ParseState {
  /** The working directory of the session. */
  cwd: string | null;
  /** The moment the session started. */
  startedAt: Timestamp | undefined;
  /** The model of the current turn. */
  model: string | undefined;
  /** The moment the file was last written. */
  updatedAt: Timestamp | undefined;
  /** The names of the tools, by the id of their call: a result does not name its tool. */
  readonly toolNames: Map<string, string>;
  /**
   * The ordinal from which the history is this session's own.
   *
   * Codex writes a forked session's file with the history of the parent replayed into it, and it
   * writes the parent's metadata there too. That history happened in another session, so it is not
   * this session's own. The own history begins at the first `turn_context` of this session, which
   * is where the replay ends. Codex says the same thing in `subagent_history_start_ordinal`, and
   * when it says it, that ordinal is the boundary.
   */
  ownHistoryFrom: number | undefined;
  /** The ordinal of the first `turn_context` of this session, once it is seen. */
  ownTurnAt: number | undefined;
  /** `true` while the replayed history of a parent is being read. */
  awaitingOwnHistory: boolean;
  /** Whether the session metadata was seen. */
  metaSeen: boolean;
  /** The id this session's own metadata names. */
  ownId: string | undefined;
  /** The parent thread this session names, when it names one. */
  parent: string | undefined;
  /** Whether the session metadata says this is a subagent; `undefined` until one says. */
  isSubagent: boolean | undefined;
}

/** A fresh parse state. */
function newParseState(): ParseState {
  return {
    cwd: null,
    startedAt: undefined,
    model: undefined,
    updatedAt: undefined,
    toolNames: new Map(),
    ownHistoryFrom: undefined,
    ownTurnAt: undefined,
    awaitingOwnHistory: false,
    metaSeen: false,
    ownId: undefined,
    parent: undefined,
    isSubagent: undefined,
  };
}

/**
 * The index of the threads Codex keeps beside its sessions: one JSON line per name it gave a
 * thread, `{ "id", "thread_name", "updated_at" }`. A later line for the same id renames it.
 */
const SESSION_INDEX = "session_index.jsonl";

const SessionIndexLineSchema = z.object({ id: z.string().min(1), thread_name: z.string() });

/**
 * The instructions Codex puts before the first message of a person: they are what the files of
 * the project say, not what the person said, so a title is never made of them.
 */
const INSTRUCTIONS_PREAMBLE = /^#\s*AGENTS\.md instructions\b/;

/** How many lines of the head of a rollout a title is looked for in. */
const TITLE_LINES = 30;

/** A session metadata line, as Codex writes it. */
const SESSION_META_MARK = Buffer.from('"type":"session_meta"');

/** What a line holds when it is a message of a user, or tells where the history of the session begins. */
const TITLE_MARKS = [
  Buffer.from('"role":"user"'),
  SESSION_META_MARK,
  Buffer.from('"type":"turn_context"'),
];

/**
 * Can the line change the title? Only a message of a user gives one, and the lines that say where
 * a forked session's own history begins decide whether that message is its own. The others are
 * not decoded: the head of a rollout holds large lines (instructions, tool lists) that say
 * nothing about it.
 */
function mattersForTitle(bytes: Uint8Array): boolean {
  const line = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return TITLE_MARKS.some((mark) => line.includes(mark));
}

/** Whether a line could be a session metadata record: only that line is decoded for lineage. */
function isSessionMetaLine(bytes: Uint8Array): boolean {
  const line = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return line.includes(SESSION_META_MARK);
}

/** The walk's signal that the position of a locator is not in the file. */
const STALE = Symbol("stale");

export class CodexReading implements SessionReading {
  readonly #harness: HarnessId;
  readonly #home: string;
  readonly #sessionsDir: string;
  /** The titles made from first messages: kept as long as this reading side lives. */
  readonly #titles = new TitleCache();

  constructor(options: CodexReadingOptions) {
    this.#harness = options.harness;
    this.#home = options.home;
    this.#sessionsDir = options.sessionsDir ?? "sessions";
  }

  /** The directory the rollouts live in. */
  get sessionsRoot(): string {
    return join(this.#home, this.#sessionsDir);
  }

  /** A line that does not parse is returned as text, an unfamiliar shape as it is. */
  readonly rawSchema: z.ZodType<unknown> = z.json();

  samePosition(a: Locator, b: Locator): boolean {
    if (a === b) return true;
    try {
      const pa = decodeLocator(a);
      const pb = decodeLocator(b);
      return (
        pa.through === pb.through &&
        pa.line === pb.line &&
        pa.byte === pb.byte &&
        pa.after === pb.after &&
        digestsCompatible(pa.digest, pb.digest)
      );
    } catch {
      return false;
    }
  }

  storageGroup() {
    return { root: canonicalStorageRoot(this.sessionsRoot), format: "codex" };
  }

  /** Fast source fingerprint probe without reading or decompressing rollout bodies. */
  async probe(): Promise<SessionSourceFingerprint[]> {
    const [names, rollouts] = await Promise.all([this.#threadNames(), this.#discover()]);
    return await mapWithConcurrency(rollouts, 32, async (rollout): Promise<SessionSourceFingerprint> => {
      const st = await stat(rollout.path).catch(() => undefined);
      const mtimeMs = st !== undefined && Number.isFinite(st.mtimeMs) && st.mtimeMs >= 0 ? Math.trunc(st.mtimeMs) : 0;
      const size = st?.size ?? 0;
      const threadName = names.get(rollout.native);
      return {
        native: rollout.native,
        sourcePath: rollout.path,
        mtimeMs,
        size,
        ...(threadName === undefined ? {} : { auxStamp: threadName }),
      };
    });
  }

  /** The sessions of the installation, oldest first. */
  async *list(filter?: SessionFilter): AsyncIterable<SessionInfo> {
    const [names, allRollouts] = await Promise.all([this.#threadNames(), this.#discover()]);
    const wanted = filter?.natives === undefined ? undefined : new Set(filter.natives);
    // A session that is not wanted is left out before anything of it is read.
    const selected = wanted === undefined ? allRollouts : allRollouts.filter((rollout) => wanted.has(rollout.native));
    const infos = await mapWithConcurrency(selected, 16, async (rollout) => await this.#infoOf(rollout, names));
    for (const info of infos) {
      if (filter?.cwd !== undefined && info.cwd !== filter.cwd) continue;
      if (filter?.since !== undefined) {
        const seen = info.updatedAt ?? info.startedAt;
        if (seen === undefined || seen < filter.since) continue;
      }
      yield info;
    }
  }

  /**
   * The records of a session, after `from` when given.
   *
   * A locator of a revision the file no longer has does not name a record any more, so the read
   * then starts from the beginning and delivers everything.
   */
  async *read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord> {
    const rollout = await this.#find(id);
    if (rollout === null) return;
    const resume = await this.#resumeOf(rollout, from);
    // A locator the file no longer holds starts the read over, and the first record says so.
    const aligned = yield* this.#deliver(rollout, resume, from !== undefined && resume === undefined);
    if (!aligned) yield* this.#deliver(rollout, undefined, true);
  }

  /**
   * Walks the rollout and yields the records after `resume`, each with its locator. It returns
   * `false` when the file holds no line where the locator says one starts: the position is stale,
   * and nothing was yielded.
   */
  async *#deliver(
    rollout: Rollout,
    resume: Position | undefined,
    restarted: boolean,
  ): AsyncGenerator<SessionRecord, boolean> {
    let first = restarted;
    for await (const entry of this.#walk(rollout, resume)) {
      if (entry === STALE) return false;
      yield { ...entry.record, ...(first ? { reanchored: true } : {}), locator: makeLocator(entry.line, entry.index + 1) } as SessionRecord;
      first = false;
    }
    return true;
  }

  /**
   * Every line is parsed, because the state it leaves is needed by the lines after it, but only the
   * records after `resume` come out. The tail line that was marked incomplete comes out again.
   */
  async *#walk(
    rollout: Rollout,
    resume: Position | undefined,
  ): AsyncGenerator<{ line: RawLine; index: number; record: Unlocated } | typeof STALE> {
    const state = newParseState();
    let aligned = resume === undefined;
    for await (const line of scanLines(rollout)) {
      const records = line.bytes.length === 0 ? [] : this.#recordsOf(line, state);
      if (resume === undefined) {
        for (const [index, record] of records.entries()) yield { line, index, record };
        continue;
      }
      if (line.byte < resume.byte) continue;
      if (!aligned) {
        if (line.byte !== resume.byte || line.line !== resume.line) {
          yield STALE;
          return;
        }
        aligned = true;
      }
      for (const [index, record] of records.entries()) {
        if (line.line === resume.line && index + 1 <= resume.after) continue;
        yield { line, index, record };
      }
    }
    if (!aligned) yield STALE;
  }

  /** Whether any record follows `resume`; `STALE` when the position is not in the file. */
  async #firstAfter(rollout: Rollout, resume: Position | undefined): Promise<boolean | typeof STALE> {
    for await (const entry of this.#walk(rollout, resume)) return entry === STALE ? STALE : true;
    return false;
  }

  /** The position of a locator, when the file still holds it; `undefined` for no locator or a stale one. */
  async #resumeOf(rollout: Rollout, from: Locator | undefined): Promise<Position | undefined> {
    if (from === undefined) return undefined;
    const position = decodeLocator(from);
    return (await this.#positionHolds(rollout, position)) ? position : undefined;
  }

  /** The harness's own record, whole, at a locator. */
  async raw(id: SessionId, locator: Locator): Promise<unknown> {
    const rollout = await this.#find(id);
    if (rollout === null) throw new Error(`codex: session ${id.native} is not on disk`);
    const position = decodeLocator(locator);
    if (!(await this.#positionHolds(rollout, position))) {
      throw new Error(`codex: locator ${locator} does not belong to the current file of ${id.native}`);
    }
    for await (const line of scanLines(rollout)) {
      if (line.byte > position.byte) break;
      if (line.byte === position.byte && line.line === position.line) return parseLine(line.bytes);
    }
    throw new Error(`codex: no record at ${locator} in session ${id.native}`);
  }

  /**
   * `unavailable` — not on disk; `failed` — the scan broke; `empty` — nothing in the range;
   * `not-scanned` — there are records niwa has not read: it copies nothing, so a range is only
   * read when a caller asks `read`.
   */
  async coverage(id: SessionId, from?: Locator): Promise<Coverage> {
    const rollout = await this.#find(id);
    if (rollout === null) return unavailableCoverage(`codex: session ${id.native} is not on disk`);
    try {
      const resume = await this.#resumeOf(rollout, from);
      let outcome = await this.#firstAfter(rollout, resume);
      // A stale position names nothing, so the whole session counts.
      if (outcome === STALE) outcome = await this.#firstAfter(rollout, undefined);
      return outcome === false ? EMPTY : NOT_SCANNED;
    } catch (error) {
      return failedCoverage(`codex: session ${id.native} could not be scanned: ${reasonOf(error)}`);
    }
  }

  /**
   * The rollouts of the installation.
   *
   * Both copies of a session count as one session: when a plain rollout and a compressed one lie
   * side by side, they are the same session, and the plain one is the one that is read. Codex
   * leaves the compressed copy behind when it compresses a rollout.
   *
   * A path that is named like a rollout is a rollout even when it cannot be read: the session is
   * still there, and reading it says so instead of pretending the session is gone.
   */
  async #discover(): Promise<Rollout[]> {
    const found = new Map<string, Rollout>();
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      const childDirs: string[] = [];
      for (const entry of entries) {
        const path = join(dir, entry.name);
        const name = nativeIdOfFileName(entry.name);
        if (name !== null) {
          const native = NativeSessionIdSchema.parse(name);
          const compressed = isCompressedName(entry.name);
          const key = baseOfArtifact(path);
          const existing = found.get(key);
          if (existing === undefined || (existing.compressed && !compressed)) {
            found.set(key, { path, native, compressed });
          }
          continue;
        }
        if (entry.isDirectory()) childDirs.push(path);
      }
      if (childDirs.length > 0) {
        await mapWithConcurrency(childDirs, 16, walk);
      }
    };
    await walk(this.sessionsRoot);
    return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /**
   * Does the position still mean what it meant?
   *
   * A rollout is only appended to, so the bytes that were final stay final and their digest holds.
   * A file in which any byte before the position was rewritten fails the digest, and a position
   * that is not at the start of a line does not name a record at all.
   */
  async #positionHolds(rollout: Rollout, position: Position): Promise<boolean> {
    try {
      const fullDigest = await this.#digestThrough(rollout, position.through);
      return fullDigest !== undefined && fullDigest.startsWith(position.digest);
    } catch {
      return false;
    }
  }

  /** The digest of the first `count` bytes of the decoded rollout; `undefined` when the file is shorter. */
  async #digestThrough(rollout: Rollout, count: number): Promise<string | undefined> {
    const hash = createHash("sha256");
    let left = count;
    if (left > 0) {
      const { source, close } = openRollout(rollout);
      try {
        for await (const chunk of source) {
          const bytes = Buffer.from(chunk as Uint8Array);
          hash.update(bytes.subarray(0, left));
          left -= Math.min(bytes.length, left);
          if (left === 0) break;
        }
      } finally {
        close();
      }
    }
    return left === 0 ? hash.digest("hex") : undefined;
  }

  /**
   * The id is the one in the file name, which is the thread id that control starts and resumes
   * sessions by. The times are the file's: a session was last updated when its file was. The
   * title is the name Codex gave the thread, else the first message of the person.
   */
  async #infoOf(rollout: Rollout, names: ReadonlyMap<string, string>): Promise<SessionInfo> {
    const name = names.get(rollout.native);
    const info = await stat(rollout.path).catch(() => undefined);
    // The name Codex gave the thread needs no look at the file. Without one, the title kept for
    // the file as it is now is used, and only a file that is new or has grown is looked into.
    const key = info === undefined ? undefined : { size: info.size, mtimeMs: info.mtimeMs };
    const kept = name !== undefined || key === undefined ? undefined : this.#titles.get(rollout.path, key);
    const { state: header, firstMessage, read } = await this.#headerOf(
      rollout,
      name === undefined && kept === undefined,
    );
    // A head that could not be read says nothing, and is not kept as "no title".
    if (name === undefined && kept === undefined && key !== undefined && read) {
      this.#titles.set(rollout.path, key, firstMessage);
    }
    const updatedAt = info === undefined ? header.updatedAt : timestamp(Math.floor(info.mtimeMs));
    const title = name ?? kept?.title ?? firstMessage;
    const parent = header.parent === undefined ? undefined : `${this.#harness} ${header.parent}`;
    return {
      id: { harness: this.#harness, native: rollout.native },
      isSubagent: header.isSubagent ?? false,
      ...(parent === undefined ? {} : { parent }),
      ...(title === undefined ? {} : { title }),
      ...(header.cwd === null ? {} : { cwd: header.cwd }),
      ...(header.startedAt === undefined ? {} : { startedAt: header.startedAt }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
  }

  /**
   * The names Codex gave its threads, by thread id. A missing or unreadable index names none; a
   * line that is not a name is passed over.
   */
  async #threadNames(): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    let text: string;
    try {
      text = await readFile(join(this.#home, SESSION_INDEX), "utf8");
    } catch {
      return names;
    }
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const parsed = SessionIndexLineSchema.safeParse(value);
      if (!parsed.success) continue;
      const name = parsed.data.thread_name.trim();
      if (name.length > 0) names.set(parsed.data.id, name);
      else names.delete(parsed.data.id);
    }
    return names;
  }

  /**
   * The head of a rollout: what it says about the session as a whole.
   *
   * The metadata is in the first lines, so only they are read. One more line is looked at for a
   * replayed parent `session_meta`, which names a forked thread's parent. With `wantTitle`, the
   * same pass goes on to the first message of the person, within the first lines only: a forked
   * session replays the history of its parent first, and the listing does not walk a history for
   * a title.
   */
  async #headerOf(
    rollout: Rollout,
    wantTitle = false,
  ): Promise<{ state: ParseState; firstMessage: string | undefined; read: boolean }> {
    const state = newParseState();
    // The records of the head are made with a state of their own, so the metadata stays as the
    // first lines left it.
    const recordState = newParseState();
    let firstMessage: string | undefined;
    let lines = 0;
    let metaAt = 0;
    try {
      for await (const line of scanLines(rollout)) {
        lines += 1;
        if (line.complete === false) break;
        if (!state.metaSeen) {
          const record = parseNativeRecord(parseLine(line.bytes));
          if (record !== null) {
            this.#applyMeta(record, state);
            if (record.type === "session_meta") metaAt = lines;
          }
        } else if (lines <= metaAt + 1 && isSessionMetaLine(line.bytes)) {
          const record = parseNativeRecord(parseLine(line.bytes));
          if (record !== null && record.type === "session_meta") this.#applyMeta(record, state);
        }
        if (wantTitle && lines <= TITLE_LINES && mattersForTitle(line.bytes)) {
          for (const record of this.#recordsOf(line, recordState)) {
            if (record.kind !== "user" || INSTRUCTIONS_PREAMBLE.test(record.text)) continue;
            firstMessage = titleFromText(record.text, INSERTION_TAGS);
            if (firstMessage !== undefined) break;
          }
        }
        const titleDone = !wantTitle || firstMessage !== undefined || lines >= TITLE_LINES;
        const lineageDone = state.metaSeen && lines >= metaAt + 1;
        if (lineageDone && titleDone) break;
      }
    } catch {
      // A head that cannot be read is a head that says nothing; the session is still listed.
      return { state, firstMessage, read: false };
    }
    return { state, firstMessage, read: true };
  }

  /** Take what a record says about the session as a whole. */
  #applyMeta(record: NativeRecord, state: ParseState): void {
    const payload = payloadOf(record);
    const at = instantOf(record.timestamp);
    if (at !== undefined) state.updatedAt = at;

    if (record.type === "session_meta") {
      if (state.metaSeen) {
        // A second session metadata is the parent's, replayed into this file. The own history of
        // the session begins at its first turn. The replayed metadata names the parent thread.
        state.awaitingOwnHistory = true;
        state.ownTurnAt = undefined;
        if (state.parent === undefined) {
          const replayed = ownThreadIdOf(payload);
          if (replayed !== undefined && replayed !== state.ownId) state.parent = replayed;
        }
        if (state.isSubagent === undefined) state.isSubagent = false;
        return;
      }
      state.metaSeen = true;
      state.ownId = ownThreadIdOf(payload) ?? state.ownId;
      const lineage = lineageOfMeta(payload);
      if (lineage.parent !== undefined) state.parent = lineage.parent;
      if (lineage.isSubagent !== undefined) state.isSubagent = lineage.isSubagent;
      const cwd = payload["cwd"];
      if (typeof cwd === "string") state.cwd = cwd;
      const stamp = instantOf(payload["timestamp"]) ?? at;
      if (stamp !== undefined) state.startedAt = stamp;
      const start = payload["subagent_history_start_ordinal"];
      if (typeof start === "number") state.ownHistoryFrom = start;
      return;
    }

    if (record.type === "turn_context") {
      const model = payload["model"];
      if (typeof model === "string") state.model = model;
      const cwd = payload["cwd"];
      if (state.cwd === null && typeof cwd === "string") state.cwd = cwd;
      if (state.ownTurnAt === undefined) state.ownTurnAt = record.ordinal;
      if (state.awaitingOwnHistory && state.ownHistoryFrom === undefined) {
        // The own history of a forked session begins at its first turn.
        state.ownHistoryFrom = state.ownTurnAt;
      }
      state.awaitingOwnHistory = false;
    }
  }

  /** The rollout of a session, or `null` when the installation does not hold it. */
  async #find(id: SessionId): Promise<Rollout | null> {
    for (const rollout of await this.#discover()) {
      if (rollout.native === id.native) return rollout;
    }
    return null;
  }

  /**
   * The records of one native line. One line may give several: a message with a call in it gives
   * an assistant record and a tool-call record.
   */
  #recordsOf(line: RawLine, state: ParseState): Unlocated[] {
    const parsed = parseLine(line.bytes);
    const record = parseNativeRecord(parsed);
    const incomplete = !line.complete;
    const base: RecordBase = { incomplete };
    if (record === null) return [unknownRecord(parsed, base)];
    const payload = payloadOf(record);
    const at = instantOf(record.timestamp);
    const stamped: RecordBase = { ...(at === undefined ? {} : { at }), incomplete };

    this.#applyMeta(record, state);

    // The replayed history of a parent is not this session's own history. It is what lies between
    // the parent's metadata and the first turn of this session.
    if (state.awaitingOwnHistory && record.type !== "turn_context") return [];
    if (
      state.ownHistoryFrom !== undefined &&
      record.ordinal !== undefined &&
      record.ordinal < state.ownHistoryFrom
    ) {
      return [];
    }

    switch (record.type) {
      case "session_meta":
      case "turn_context":
        // They say what the session is, not what happened in it; the reading side holds that in
        // the session itself.
        return [];
      case "response_item":
        return this.#conversationRecords(payload, state, stamped, parsed);
      case "event_msg":
        return this.#eventRecords(payload, stamped);
      case "compacted":
        return [{ kind: "compaction", summary: compactionSummary(payload), ...stamped }];
      case "realtime_item":
        return this.#realtimeRecords(payload, state, stamped, parsed);
      case "world_state":
      case "token_usage_record":
      case "inter_agent_communication_metadata":
        return [metadataRecord(parsed, stamped)];
      default:
        // Anything else the format grows is kept whole, and never fails the read.
        return [unknownRecord(parsed, stamped)];
    }
  }

  /** The records of the conversation layer: what the model was given and produced. */
  #conversationRecords(
    payload: Record<string, unknown>,
    state: ParseState,
    base: RecordBase,
    raw: unknown,
  ): Unlocated[] {
    const kind = payload["type"];
    if (kind === "message") {
      const role = payload["role"];
      const content = payload["content"];
      const { text, images } = messageOf(content);
      if (role === "user") {
        const inserted = insertedRanges(text, INSERTION_TAGS);
        const preamble = Array.isArray(content) && content.length > 1 ? textsOf(content.slice(0, 1)) : "";
        const environment = inserted[0];
        if (environment?.from === preamble.length + 1 && STARTUP_INSTRUCTIONS.test(preamble) &&
          text.startsWith(`${preamble}\n<environment_context>`)) {
          inserted[0] = { ...environment, from: 0 };
        }
        return [{ kind: "user", text, inserted, ...(images.length > 0 ? { images } : {}), ...base }];
      }
      if (role === "assistant") {
        return [
          {
            kind: "assistant",
            text,
            ...(state.model === undefined ? {} : { model: state.model }),
            ...base,
          },
        ];
      }
      if (role === "developer" || role === "system") return [metadataRecord(raw, base)];
      return [unknownRecord(raw, base)];
    }
    if (kind === "additional_tools" || kind === "agent_message" || kind === "configuration_update") {
      return [metadataRecord(raw, base)];
    }
    if (kind === "function_call" || kind === "custom_tool_call") {
      const callId = payload["call_id"];
      const name = payload["name"];
      if (typeof callId !== "string" || callId.length === 0) return [unknownRecord(raw, base)];
      if (typeof name === "string" && name.length > 0) state.toolNames.set(callId, name);
      const input = kind === "custom_tool_call" ? payload["input"] : argumentsOf(payload["arguments"]);
      const tool = typeof name === "string" && name.length > 0 ? name : "unknown";
      const checklist = codexChecklist(tool, input);
      return [
        {
          kind: "tool-call",
          callId,
          name: tool,
          ...codexToolShape(tool, input),
          ...(input === undefined ? {} : { input: jsonOf(input) }),
          ...base,
        },
        ...(checklist === undefined ? [] : [{ kind: "checklist" as const, callId, items: checklist.items, ...base }]),
      ];
    }
    if (kind === "function_call_output" || kind === "custom_tool_call_output") {
      const rawMeta =
        typeof raw === "object" && raw !== null && !Array.isArray(raw)
          ? (raw as { metadata?: unknown }).metadata
          : undefined;
      const isAmbientContext =
        typeof rawMeta === "object" &&
        rawMeta !== null &&
        !Array.isArray(rawMeta) &&
        (rawMeta as { additional_context_tool_output?: unknown }).additional_context_tool_output === true;
      const rawCallId = payload["call_id"];
      const fallbackId = payload["id"];
      if (typeof rawCallId !== "string" || rawCallId.length === 0) {
        if (isAmbientContext) return [metadataRecord(raw, base)];
        if (typeof fallbackId !== "string" || fallbackId.length === 0) return [unknownRecord(raw, base)];
      }
      const callId = typeof rawCallId === "string" && rawCallId.length > 0 ? rawCallId : (fallbackId as string);
      const { output, images } = outputOf(payload["output"]);
      const outcome = outcomeOf(output, payload["status"]);
      const payloadName = payload["name"];
      const name = state.toolNames.get(callId) ?? (typeof payloadName === "string" && payloadName.length > 0 ? payloadName : undefined);
      return [
        {
          kind: "tool-result",
          callId,
          ...(name === undefined ? {} : { name }),
          output: optionalJsonOf(output),
          ...(outcome === undefined ? {} : { ok: outcome.ok }),
          ...(images.length > 0 ? { images } : {}),
          ...base,
        },
      ];
    }
    if (kind === "reasoning") {
      // The words of the thought when Codex wrote them out, else its summaries. A thought kept
      // only as sealed text has no words to read: it is a thought all the same, and redacted. The
      // item itself is what `raw` gives under the locator.
      const written = textsOf(payload["content"]);
      const text = written !== "" ? written : textsOf(payload["summary"]);
      const sealed = typeof payload["encrypted_content"] === "string" && payload["encrypted_content"] !== "";
      if (text === "" && !sealed) return [unknownRecord(raw, base)];
      return [{ kind: "thinking", text, redacted: text === "", ...base }];
    }
    // Anything else the format grows is kept whole, so that nothing of the session is lost.
    return [unknownRecord(raw, base)];
  }

  /**
   * The records of the event layer: what only it knows.
   *
   * The event layer repeats the conversation under its own ids. What it alone knows is that a
   * subagent was spawned.
   */
  #eventRecords(payload: Record<string, unknown>, base: RecordBase): Unlocated[] {
    switch (payload["type"]) {
      case "item_completed": {
        // A paginated rollout carries the item whole under `item`.
        const item = payload["item"];
        return typeof item === "object" && item !== null && !Array.isArray(item)
          ? this.#subAgentRecords(item as Record<string, unknown>, base)
          : [];
      }
      case "sub_agent_activity":
        // A legacy rollout writes the event itself, with the same fields.
        return this.#subAgentRecords(payload, base);
      default:
        // The rest of the event layer repeats the conversation layer, which was read already. The
        // compaction events are among them: `compacted` is written next to each one.
        return [];
    }
  }

  /** A spawned subagent is a nested record; its other activity is not. */
  #subAgentRecords(activity: Record<string, unknown>, base: RecordBase): Unlocated[] {
    const type = activity["type"];
    if (type !== "SubAgentActivity" && type !== "sub_agent_activity") return [];
    if (activity["kind"] !== "started") return [];
    const child = activity["agent_thread_id"];
    if (typeof child !== "string" || child.length === 0) return [];
    return [
      { kind: "nested", child: { harness: this.#harness, native: NativeSessionIdSchema.parse(child) }, ...base },
    ];
  }

  /**
   * The records of the voice mode: the transcript of the conversation.
   *
   * These segments carry the conversation itself, and the conversation layer does not repeat them,
   * so they are read as what they are.
   */
  #realtimeRecords(
    payload: Record<string, unknown>,
    state: ParseState,
    base: RecordBase,
    raw: unknown,
  ): Unlocated[] {
    if (payload["type"] !== "transcript_segment") return [];
    const role = payload["role"];
    const text = payload["text"];
    if (typeof text !== "string" || text.length === 0) return [];
    // What a voice transcript holds is what was said: nothing in it is inserted.
    if (role === "user") return [{ kind: "user", text, inserted: [], ...base }];
    if (role === "assistant") {
      return [
        {
          kind: "assistant",
          text,
          ...(state.model === undefined ? {} : { model: state.model }),
          ...base,
        },
      ];
    }
    return [unknownRecord(raw, base)];
  }
}

function unknownRecord(raw: unknown, base: RecordBase): Unlocated {
  return { kind: "unknown", raw, ...base };
}

function metadataRecord(raw: unknown, base: RecordBase): Unlocated {
  return { kind: "unknown", metadata: true, raw, ...base };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
