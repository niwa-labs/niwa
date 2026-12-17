/**
 * The reading side: how niwa reads what a harness already holds. One interface for every harness
 *. Niwa copies nothing: it keeps a pointer and an index and reads
 * through this side on demand.
 */

import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import type { Timestamp } from "@niwa-labs/core";

import {
  AssistantEventSchema,
  ChecklistEventSchema,
  CompactionEventSchema,
  ImageMarkSchema,
  InsertedRangeSchema,
  InsertionOriginSchema,
  LocatorSchema,
  NativeSessionIdSchema,
  NestedEventSchema,
  PermissionEventSchema,
  SessionIdSchema,
  ThinkingEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  UnknownEventSchema,
  UserEventSchema,
  sameSession,
  sessionId,
} from "./events.ts";
import type {
  ImageMark,
  InsertedRange,
  InsertionOrigin,
  Locator,
  NativeSessionId,
  SessionId,
} from "./events.ts";

export {
  ImageMarkSchema,
  InsertedRangeSchema,
  InsertionOriginSchema,
  LocatorSchema,
  NativeSessionIdSchema,
  SessionIdSchema,
  sameSession,
  sessionId,
};
export type { ImageMark, InsertedRange, InsertionOrigin, Locator, NativeSessionId, SessionId };

/** What the reading side knows for sure about a session; an unknown field is absent. */
export interface SessionInfo {
  readonly id: SessionId;
  /**
   * A readable title: the harness's own name or summary of the session when it has one, else its
   * first message from a person, trimmed (`titleFromText`).
   */
  readonly title?: string;
  readonly cwd?: string;
  readonly startedAt?: Timestamp;
  readonly updatedAt?: Timestamp;
  /** The session this one was spawned in, as a `<harness> <native>` reference, when it has one. */
  readonly parent?: string;
  /** Whether this session is a subagent spawned inside another session. */
  readonly isSubagent?: boolean;
}

export interface SessionFilter {
  readonly cwd?: string;
  /** Only sessions changed at or after this moment. */
  readonly since?: Timestamp;
  /**
   * Only the sessions with these native ids. The reading side leaves the others out before it
   * reads anything of them, so what a caller wants of a few sessions does not cost a look at all.
   */
  readonly natives?: readonly string[];
}

/**
 * How much of a session or a range was read. "I do not know" is never shown as "nothing": only
 * `empty` means there is nothing there.
 */
export type Coverage =
  | { readonly status: "not-scanned" }
  | { readonly status: "empty" }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

export const NOT_SCANNED: Coverage = { status: "not-scanned" };
export const EMPTY: Coverage = { status: "empty" };

export function failedCoverage(reason: string): Coverage {
  return { status: "failed", reason };
}

export function unavailableCoverage(reason: string): Coverage {
  return { status: "unavailable", reason };
}

/** What every stored record attaches to a unified `SessionEvent`: where it lives, when it happened, and whether it is whole. */
export const StoredEventFields = {
  locator: LocatorSchema,
  at: z.number().int().nonnegative().optional(),
  /** A half-written tail of a running session: marked, and the reader does not move past it. */
  incomplete: z.boolean().default(false),
  /**
   * Set on the first record of a read that started over: the locator it was given belonged to
   * another source (another file, another revision) and could not be followed, so what comes is
   * the session from its beginning and not what followed the locator.
   */
  reanchored: z.literal(true).optional(),
};

export const UserRecordSchema = UserEventSchema.extend(StoredEventFields);

export const AssistantRecordSchema = AssistantEventSchema.extend(StoredEventFields);

/** What the model thought before it answered; a thought the harness keeps sealed has no text. */
export const ThinkingRecordSchema = ThinkingEventSchema.extend(StoredEventFields);

export const ToolCallRecordSchema = ToolCallEventSchema.extend({
  /** The harness's id of the call, so its result can be paired with it. */
  callId: z.string().min(1),
  ...StoredEventFields,
});

export const ToolResultRecordSchema = ToolResultEventSchema.extend({
  callId: z.string().min(1),
  ...StoredEventFields,
});

/** The harness replaced the context with its own summary. */
export const CompactionRecordSchema = CompactionEventSchema.extend({
  summary: z.string(),
  ...StoredEventFields,
});

/**
 * The agent's checklist of its work, whole, as an update left it. `callId` names the tool call
 * that made the update, when a call did.
 */
export const ChecklistRecordSchema = ChecklistEventSchema.extend(StoredEventFields);

/**
 * A tool call that asked for permission, as the harness recorded it, and what became of it:
 * `allowed`, `denied`, or `unanswered` when the transcript holds no answer.
 */
export const PermissionRecordSchema = PermissionEventSchema.extend(StoredEventFields);

/** The harness spawned a session inside this one. */
export const NestedRecordSchema = NestedEventSchema.extend(StoredEventFields);

/**
 * A record niwa does not understand: an unfamiliar record is "unknown" with its raw data kept,
 * never an error.
 */
export const UnknownRecordSchema = UnknownEventSchema.extend(StoredEventFields);

/**
 * The common record kinds: few, and the same for every harness. Each record extends the matching
 * `SessionEvent` kind with storage metadata (`locator`, `incomplete`, `reanchored`), so every
 * `SessionRecord` / `StoredSessionEvent` is directly assignable to `SessionEvent`.
 */
export const SessionRecordSchema = z.discriminatedUnion("kind", [
  UserRecordSchema,
  AssistantRecordSchema,
  ThinkingRecordSchema,
  ToolCallRecordSchema,
  ToolResultRecordSchema,
  ChecklistRecordSchema,
  PermissionRecordSchema,
  CompactionRecordSchema,
  NestedRecordSchema,
  UnknownRecordSchema,
]);

export type SessionRecord = z.output<typeof SessionRecordSchema>;

/** Alias emphasizing that stored transcript records are `SessionEvent`s with reading metadata (`locator`, `incomplete`, `reanchored`). */
export const StoredSessionEventSchema = SessionRecordSchema;
export type StoredSessionEvent = SessionRecord;

/** The kind of a session record, by name. */
export type SessionRecordKind = SessionRecord["kind"];

/** Canonical physical storage descriptor used to deduplicate shared-home harness installations. */
export interface SessionStorageGroup {
  /** Canonical realpath of the sessions storage root on disk. */
  readonly root: string;
  /** Storage format family ("agy", "claude", "codex", "minimax", "pi", "grok", "opencode", "zcode", "deepseek"). */
  readonly format: string;
  /** Higher rank means strict superset reader for the same root+format (e.g. ncode=1 with perSessionStores over mcode=0). */
  readonly supersetRank?: number;
}

/**
 * Lightweight on-disk source fingerprint for one session, produced without parsing transcript
 * contents. Used by `@niwa-labs/history` to skip re-reading unchanged sessions when updating its
 * persistent SQLite metadata cache and full-text search index.
 */
export interface SessionSourceFingerprint {
  /** Native session id as this reading side names it. */
  readonly native: NativeSessionId;
  /** Canonical backing file path or logical storage key (e.g. `<dbPath>#<id>`). */
  readonly sourcePath: string;
  /** Last modification time of the backing source in epoch ms (integer). */
  readonly mtimeMs: number;
  /** Byte size or monotonic revision of the backing source. */
  readonly size: number;
  /** Optional version stamp for auxiliary metadata (e.g. thread title index) that invalidates metadata only. */
  readonly auxStamp?: string;
  /**
   * Optional pre-resolved metadata when the backend (e.g. a single SQLite sessions table) already
   * retrieves complete `SessionInfo` during probing at zero extra cost.
   */
  readonly info?: SessionInfo;
}

/**
 * The reading side of a harness. An undeclared ability is refused by name and an installation that
 * cannot serve one says so (capabilities.ts).
 */
export interface SessionReading {
  /** Lists sessions from the harness's files; the harness need not be running. */
  list(filter?: SessionFilter): AsyncIterable<SessionInfo>;

  /**
   * Optional fast source probe returning lightweight `(native, sourcePath, mtimeMs, size)`
   * fingerprints without parsing transcript bodies. Callers fall back to `list()` when omitted.
   */
  probe?(): Promise<readonly SessionSourceFingerprint[]> | AsyncIterable<SessionSourceFingerprint>;

  /** Reads a session; `from` is a locator taken from an earlier record of the same session. */
  read(id: SessionId, from?: Locator): AsyncIterable<SessionRecord>;

  /** Follows a session while it grows. */
  watch?(id: SessionId): AsyncIterable<SessionRecord>;

  /** The harness's own record whole, at a locator. Never written into niwa's journal. */
  raw(id: SessionId, locator: Locator): Promise<unknown>;

  /** The schema of `raw`. */
  readonly rawSchema: z.ZodType<unknown>;

  /** Coverage of a session, or of the range after `from`. */
  coverage(id: SessionId, from?: Locator): Promise<Coverage>;

  /** Whether two locators refer to the same canonical position across compatible encodings. */
  samePosition?(a: Locator, b: Locator): boolean;

  /** Physical storage group descriptor for deduplicating shared-home installations. */
  storageGroup?(): SessionStorageGroup | undefined;
}

/** Run an async mapper over `items` with bounded concurrency, preserving input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        out[index] = await fn(items[index]!, index);
      }
    }),
  );
  return out;
}

/** Compare two locators using the reading adapter's canonical equivalence when available. */
export function sameLocatorPosition(
  reading: Pick<SessionReading, "samePosition"> | undefined,
  a: Locator,
  b: Locator,
): boolean {
  if (a === b) return true;
  return reading?.samePosition?.(a, b) ?? false;
}

/** Resolve a path to its canonical realpath, resolving the nearest existing ancestor when absent. */
export function canonicalStorageRoot(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let current = abs;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.unshift(current.slice(parent.length).replace(/^[/\\]+/, ""));
      current = parent;
      try {
        return join(realpathSync(current), ...tail);
      } catch {
        // Keep walking upward.
      }
    }
  }
}

/**
 * The stretches of a message's text that sit in a tag a harness wraps its own insertions in: `tags`
 * names each tag and who puts it there. A stretch takes in the whitespace that follows it, so what
 * is left of the message reads as the person wrote it, and tags that touch, from one origin, are one stretch. An unlisted tag is the person's own.
 */
export function insertedRanges(text: string, tags: Readonly<Record<string, InsertionOrigin>>): InsertedRange[] {
  const names = Object.keys(tags);
  if (names.length === 0) return [];
  const block = new RegExp(`<(${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b[^>]*>[\\s\\S]*?</\\1>\\s*`, "g");
  const ranges: InsertedRange[] = [];
  for (const match of text.matchAll(block)) {
    const origin = tags[match[1]!]!;
    const last = ranges[ranges.length - 1];
    // Tags that touch and come from the same place are one stretch.
    if (last !== undefined && last.origin === origin && last.to === match.index) ranges[ranges.length - 1] = { ...last, to: match.index + match[0].length };
    else ranges.push({ from: match.index, to: match.index + match[0].length, origin });
  }
  return ranges;
}

/**
 * The images among the blocks of a message or a tool result, taken out: `image` says of a block
 * whether it is an image, and its media type when it knows it. What is left is the blocks that are
 * not images, in order, and each image is a mark whose `at` is how many of those stand before it.
 */
export function takeImages<T>(
  blocks: readonly T[],
  image: (block: T) => { readonly mime?: string | undefined } | undefined,
): { readonly rest: T[]; readonly images: ImageMark[] } {
  const rest: T[] = [];
  const images: ImageMark[] = [];
  for (const block of blocks) {
    const found = image(block);
    if (found === undefined) rest.push(block);
    else images.push({ at: rest.length, ...(found.mime === undefined ? {} : { mime: found.mime }) });
  }
  return { rest, images };
}

/** About how long a title made from a message is. */
export const TITLE_LENGTH = 60;

/**
 * A readable title made from the text of a message.
 *
 * What a harness or niwa wrapped in a tag of its own is not what the person said, so it is cut
 * out: `tags` names those tags, as for `insertedRanges`, and a tag it does not name is the
 * person's own and stays in the title. Whitespace is collapsed and the rest is cut to about 60
 * characters, at a word when one is near. `undefined` when nothing is left.
 */
export function titleFromText(text: string, tags: Readonly<Record<string, InsertionOrigin>> = {}): string | undefined {
  let rest = "";
  let at = 0;
  for (const range of insertedRanges(text, tags)) {
    rest += `${text.slice(at, range.from)} `;
    at = range.to;
  }
  const said = `${rest}${text.slice(at)}`.replace(/\s+/g, " ").trim();
  if (said.length === 0) return undefined;
  if (said.length <= TITLE_LENGTH) return said;
  const head = said.slice(0, TITLE_LENGTH);
  // A cut that falls between two words keeps the whole of the last one.
  const space = said[TITLE_LENGTH] === " " ? TITLE_LENGTH : head.lastIndexOf(" ");
  return `${(space > TITLE_LENGTH / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** How many records the title of a session is looked for in, at most. */
const TITLE_RECORDS = 50;

/**
 * The title of a session made from its first message from a person, among its first records.
 *
 * A message that is not what a person said can be passed over with `skip` (a harness's own
 * preamble, for one); `tags` are the wrappers of insertions to cut out of it (`titleFromText`). Reading stops at the first message that gives a title.
 */
export async function firstMessageTitle(
  records: AsyncIterable<SessionRecord>,
  skip?: (text: string) => boolean,
  tags?: Readonly<Record<string, InsertionOrigin>>,
): Promise<string | undefined> {
  let seen = 0;
  for await (const record of records) {
    if (seen >= TITLE_RECORDS) return undefined;
    seen += 1;
    if (record.kind !== "user" || (skip?.(record.text) ?? false)) continue;
    const title = titleFromText(record.text, tags);
    if (title !== undefined) return title;
  }
  return undefined;
}

/** The file a title was made from, as it was when the title was made. */
export interface TitleKey {
  readonly size: number;
  readonly mtimeMs: number;
}

/**
 * The titles made from the first messages of session files, kept in memory by the reading side
 * that made them.
 *
 * A title is found by reading the head of a file, which for a compressed one means decoding it,
 * and a listing does that for every session. A title kept under the path of its file, with the
 * size and the time the file had, is read again only when the file is not the same: a session
 * that grows is looked at again, one that does not is not. A session without a title is kept
 * too, so it is not looked for on every listing. The cache lives as long as the reading side,
 * and nothing is written to disk.
 */
export class TitleCache {
  readonly #entries = new Map<string, { key: TitleKey; title: string | undefined }>();

  /** The title kept for the file, `{ title: undefined }` for a kept absence, `undefined` for nothing kept. */
  get(path: string, key: TitleKey): { title: string | undefined } | undefined {
    const kept = this.#entries.get(path);
    if (kept === undefined || kept.key.size !== key.size || kept.key.mtimeMs !== key.mtimeMs) return undefined;
    return { title: kept.title };
  }

  /** Keep the title found in the file as it was at `key`. */
  set(path: string, key: TitleKey, title: string | undefined): void {
    this.#entries.set(path, { key, title });
  }

  /** How many files have a title or an absence kept. */
  get size(): number {
    return this.#entries.size;
  }
}
