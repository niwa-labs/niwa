/**
 * The records of the history side: what a read, a search and the coverage of a transcript are given and answer with.
 * The transcript itself is never written into the journal.
 */

import { z } from "zod";

import { FieldChunkSchema, actionRef, queryOf, record } from "@niwa-labs/core";
import type { TypeQuery } from "@niwa-labs/core";
import { BriefSchema, DigestEntrySchema, DigestModeSchema, FileIndexSchema, ReadFieldSchema, ReadFullHintSchema } from "@niwa-labs/digest";
import {
  AssistantRecordSchema,
  ChecklistRecordSchema,
  CompactionRecordSchema,
  HarnessIdSchema,
  LocatorSchema,
  NestedRecordSchema,
  PermissionRecordSchema,
  SessionIdSchema,
  ThinkingRecordSchema,
  ToolCallRecordSchema,
  ToolResultRecordSchema,
  UnknownRecordSchema,
  UserRecordSchema,
} from "@niwa-labs/harness";
import type { SessionId } from "@niwa-labs/harness";

/** How many matches a search answers with when it is not told. */
export const DEFAULT_SEARCH_LIMIT = 10;

/** How many matches a search answers with at most. */
export const MAX_SEARCH_LIMIT = 200;

/** Max snippet characters emitted for one search match. */
export const MAX_SEARCH_SNIPPET_CHARS = 240;

/** All transcript record kinds recognized by search and read filters. */
export const SessionRecordKindSchema = z.enum([
  "user",
  "assistant",
  "thinking",
  "tool-call",
  "tool-result",
  "checklist",
  "permission",
  "compaction",
  "nested",
  "unknown",
]);
export type PublishedRecordKind = z.output<typeof SessionRecordKindSchema>;

/** What a search is given, beside what it searches in. */
export const SearchQuerySchema = z.object({
  query: z.string().trim().min(1).describe("Space-separated words (all must match, case-insensitive)"),
  kind: z
    .union([SessionRecordKindSchema, z.array(SessionRecordKindSchema).min(1)])
    .optional()
    .describe("Filter matches by transcript record kind"),
  limit: z.number().int().positive().max(MAX_SEARCH_LIMIT).optional().describe("Max matches returned (default 10, max 200)"),
  offset: z.number().int().nonnegative().optional().describe("Skip first N matches (conflicts with cursor)"),
  cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
});
export type SearchQuery = z.infer<typeof SearchQuerySchema>;

/** One record that matched. */
export const SearchMatchSchema = z.object({
  /** The session this match belongs to; present in cross-session search and omitted in single-session search. */
  session: SessionIdSchema.optional(),
  /** Readable session title when known (cross-session search). */
  title: z.string().optional(),
  /** Canonical working directory of the session when known (cross-session search). */
  cwd: z.string().optional(),
  /** Epoch ms timestamp of the record or session when known (cross-session search). */
  at: z.number().int().nonnegative().optional(),
  /** The number of the record in the transcript, counted from 0 over every record. */
  index: z.number().int().nonnegative(),
  /** The kind of the record. */
  kind: z.string().min(1),
  /** Where the record is, as the reading side names it. */
  locator: z.string().min(1),
  /** A short piece of the record around the first word that matched. */
  snippet: z.string(),
  /** Present when the snippet was shortened from the full matching text. */
  truncated: z.literal(true).optional(),
  /** Full UTF-8 byte length of the matched text when `truncated` is true. */
  totalBytes: z.number().int().nonnegative().optional(),
  /** Exact read action invocation to fetch the complete record content when `truncated` is true. */
  readHint: z.string().optional(),
});
export type SearchMatch = z.infer<typeof SearchMatchSchema>;

/** How much was read: only `empty` says there is nothing. */
export const CoverageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not-scanned") }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("failed"), reason: z.string() }),
  z.object({ status: z.literal("unavailable"), reason: z.string() }),
]);

const PublishedFields = {
  locator: LocatorSchema.optional(),
  incomplete: z.boolean().optional(),
  truncated: z.literal(true).optional(),
  groupIndex: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readFull: ReadFullHintSchema.optional(),
};

/**
 * The record of a session, as the actions report it.
 *
 * `locator` is optional because `locators: "edges"` (default) keeps locators only on page edges
 * and truncated records; `incomplete: false` and empty `inserted: []` are omitted.
 */
export const SessionRecordSchema = z.discriminatedUnion("kind", [
  UserRecordSchema.extend(PublishedFields),
  AssistantRecordSchema.extend(PublishedFields),
  ThinkingRecordSchema.extend(PublishedFields),
  ToolCallRecordSchema.extend(PublishedFields),
  ToolResultRecordSchema.extend(PublishedFields),
  ChecklistRecordSchema.extend(PublishedFields),
  PermissionRecordSchema.extend(PublishedFields),
  CompactionRecordSchema.extend(PublishedFields),
  NestedRecordSchema.extend(PublishedFields),
  // The raw data of an unfamiliar record is kept by the reading side, not published here.
  UnknownRecordSchema.omit({ raw: true }).extend(PublishedFields),
]);

export { FileIndexSchema };

/** How much of a session a read keeps: every record (`full`), a digest, or a brief. */
export const ReadModeSchema = DigestModeSchema;

/** How locators are attached in `mode: "full"`. */
export const ReadLocatorsSchema = z.enum(["edges", "all", "none"]);
export type ReadLocators = z.output<typeof ReadLocatorsSchema>;

/** Default and bounds for digest/brief budget in tokens (1 token = 4 UTF-8 bytes). */
export const MIN_READ_BUDGET = 256;
export const DEFAULT_READ_BUDGET = 4_000;
export const MAX_READ_BUDGET = 40_000;

/** Default and bounds for `mode: "full"` record count and byte cap. */
export const DEFAULT_FULL_LIMIT = 20;
export const MAX_FULL_LIMIT = 250;
export const MIN_READ_MAX_BYTES = 1_024;
export const DEFAULT_READ_MAX_BYTES = 16_384;
export const MAX_READ_MAX_BYTES = 65_536;

/** A window of a compressed read: what it holds, where the next starts, and the file index to give it. */
export const DigestReadSchema = z.object({
  view: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("digest"), entries: z.array(DigestEntrySchema) }),
    z.object({ mode: z.literal("brief"), brief: BriefSchema }),
  ]),
  /** Where the next window reads from (`from`); `null` when this one read to the end. */
  next: LocatorSchema.nullable(),
  /** The last record the window holds: where a session that still grows is read on from later. */
  upto: LocatorSchema.nullable(),
  /** The file index after this window: omitted when empty in brief mode. */
  files: FileIndexSchema.optional(),
  /** Set when the carried-in file dictionary had to reset at this window boundary to fit the budget. */
  filesReset: z.literal(true).optional(),
  /** How many records left nothing in the window. */
  omitted: z.number().int().nonnegative(),
  /**
   * True when the read started over: the position it was given belonged to another source, so the
   * window is the session from its beginning, and what was gathered from the windows before no longer holds.
   */
  restarted: z.boolean(),
});

/**
 * What a read of a transcript is given beside the session.
 */
const readFields = {
  mode: ReadModeSchema.optional().describe("View mode (\"digest\" default, \"brief\", or \"full\")"),
  from: z.string().min(1).optional().describe("Continue forward after this locator (conflicts with window)"),
  window: z
    .object({
      limit: z.number().int().positive().max(MAX_FULL_LIMIT),
      before: z.string().min(1).optional(),
    })
    .describe("Backward slice ({ limit, before? }; conflicts with from/digest)")
    .optional(),
  limit: z.number().int().positive().max(MAX_FULL_LIMIT).optional().describe("Max records in full forward mode (default 20, max 250)"),
  budget: z
    .number()
    .int()
    .min(MIN_READ_BUDGET)
    .max(MAX_READ_BUDGET)
    .optional()
    .describe("Response budget in tokens for digest/brief (default 4000, max 40000)"),
  locators: ReadLocatorsSchema.optional().describe("Locators in full mode (\"edges\" default, \"all\", or \"none\")"),
  sources: z.boolean().optional().describe("Include per-entry source locators in digest/brief (default false)"),
  includeThinking: z.boolean().optional().describe("Include reasoning blocks in digest/brief (default false)"),
  includeUnknown: z.boolean().optional().describe("Include unrecognized raw harness records (default false)"),
  files: FileIndexSchema.optional().describe("File dictionary carried across incremental digest pages"),
  atLocator: z.string().min(1).optional().describe("Exact record locator for chunked large-field read"),
  groupIndex: z.number().int().nonnegative().optional().describe("0-based record index within atLocator group"),
  field: ReadFieldSchema.optional().describe("Field to chunk (\"text\", \"input\", \"output\", \"summary\", \"raw\")"),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked field read"),
  maxBytes: z
    .number()
    .int()
    .min(MIN_READ_MAX_BYTES)
    .max(MAX_READ_MAX_BYTES)
    .optional()
    .describe("Max UTF-8 page or chunk bytes (default 16384, max 65536)"),
} as const;

/** The input of a read of a transcript: the session, as the caller names it, beside `readFields`, with the rules that bind them. */
export function readInput<Session extends z.ZodType>(session: Session) {
  return z
    .object({ session, ...readFields })
    .refine((input) => input.from === undefined || input.window === undefined, "from and window cannot be combined")
    .refine(
      (input) => input.window === undefined || input.mode === undefined || input.mode === "full",
      "window reads records: it takes no digest or brief",
    )
    .refine(
      (input) => input.atLocator === undefined || (input.from === undefined && input.window === undefined),
      "atLocator cannot be combined with from or window",
    )
    .refine(
      (input) =>
        input.atLocator !== undefined ||
        (input.field === undefined && input.offsetBytes === undefined && input.groupIndex === undefined),
      "field, offsetBytes, and groupIndex require atLocator",
    );
}

/** What a read of a transcript answers with. */
export const ReadAnswerSchema = z.object({
  /** Records returned in `mode: "full"`; omitted in `digest`, `brief`, and chunk reads. */
  records: z.array(SessionRecordSchema).optional(),
  /** Present when coverage is empty, failed, or unavailable; omitted for normal `not-scanned` reads. */
  coverage: CoverageSchema.optional(),
  /** Pagination metadata for `mode: "full"` reads. */
  page: z
    .object({
      hasEarlier: z.boolean(),
      before: z.string().min(1).optional(),
      hasLater: z.boolean().optional(),
      nextLocator: z.string().min(1).optional(),
    })
    .optional(),
  /** Count of unrecognized records skipped when `includeUnknown` is false. */
  omittedUnknown: z.number().int().positive().optional(),
  /** The window of a digest or a brief. */
  digest: DigestReadSchema.optional(),
  /** UTF-8 field chunk returned for `atLocator` chunked reads. */
  chunk: FieldChunkSchema.optional(),
});

/** A watch of a session began: the session, its harness, the directory it works in when the harness says, and its process when known. */
export const HistorySessionSeen = record(
  "history.session.seen",
  z.object({
    session: SessionIdSchema,
    harness: HarnessIdSchema,
    cwd: z.string().optional(),
    /** The process of the harness the session runs in, when the watch was given it. */
    pid: z.number().int().positive().optional(),
  }),
);

/** A watched session wrote nothing for a while: what it holds up to here can be worked on. */
export const HistorySessionPaused = record(
  "history.session.paused",
  z.object({ session: SessionIdSchema, upto: LocatorSchema, why: z.enum(["idle"]) }),
);

/**
 * What told a watch that its session is over.
 */
export const EndSignalSchema = z.enum(["session-ended", "end-hook", "idle", "process-gone", "new-binding"]);
export type EndSignal = z.output<typeof EndSignalSchema>;

/** The signals that only suggest an end: the others say it. */
export const GUESSED_SIGNALS: readonly EndSignal[] = ["idle", "process-gone", "new-binding"];

/**
 * A watched session is over: `exact` when niwa or the harness said so, `guessed` when only a sign
 * points to it, which is all a transcript can tell of another harness's session.
 */
export const HistorySessionEnded = record(
  "history.session.ended",
  z.object({ session: SessionIdSchema, certainty: z.enum(["exact", "guessed"]), why: EndSignalSchema.optional() }),
);

/**
 * The end of one watched session: what a script waits for, a reader reads and a handler subscribes
 * to. The id of a session has two parts, and the filter holds both.
 */
export function sessionEnded(session: SessionId): TypeQuery<z.output<typeof HistorySessionEnded.schema>> {
  return queryOf(HistorySessionEnded, { "session.harness": session.harness, "session.native": session.native });
}

/** A watch was stopped before the session ended. */
export const HistorySessionUnwatched = record("history.session.unwatched", z.object({ session: SessionIdSchema }));

/**
 * How far the agent's checklist is, written when it changes; the checklist itself is read on demand.
 */
export const SessionProgress = record(
  "session.progress",
  z.object({ session: SessionIdSchema, done: z.number().int().nonnegative(), total: z.number().int().nonnegative(), at: LocatorSchema.optional() }),
);

/** The record types the history plugin declares. */
export const HISTORY_TYPES = [HistorySessionSeen, HistorySessionPaused, HistorySessionEnded, HistorySessionUnwatched, SessionProgress] as const;

export const historyWatch = actionRef("history.watch", {
  description: "Follow a local harness session for checklist changes, pauses, and exit signals.",
  input: z.object({
    session: SessionIdSchema.describe("Native session ref ({ harness, native })"),
    pid: z.number().int().positive().optional().describe("Harness OS PID whose exit signals session end"),
  }),
  output: z.object({ watching: z.boolean() }),
});

export const historySignal = actionRef("history.signal", {
  description: "Report an external termination signal for a watched unmanaged session.",
  input: z.object({
    session: SessionIdSchema.describe("Native session ref ({ harness, native })"),
    signal: z.enum(["end-hook", "process-gone", "new-binding"]).describe("Termination signal kind (hook or process/binding heuristic)"),
  }),
  output: z.object({ ended: z.boolean() }),
});

export const historyUnwatch = actionRef("history.unwatch", {
  description: "Stop following a watched local harness session.",
  input: z.object({
    session: SessionIdSchema.describe("Native session ref ({ harness, native })"),
  }),
  output: z.object({ stopped: z.boolean() }),
});

/** How many sessions a list answers with when it is not told, and at most. */
export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 200;

/** One session a reading side lists, as the side knows it; an unknown field is absent. */
export const SessionListingSchema = z.object({
  session: SessionIdSchema,
  title: z.string().optional(),
  cwd: z.string().optional(),
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  /** The session this one was spawned in, as a `<harness> <native>` reference, when it has one. */
  parent: z.string().min(1).optional(),
  /** Whether this session is a subagent spawned inside another session. */
  isSubagent: z.boolean().optional(),
});
export type SessionListing = z.output<typeof SessionListingSchema>;

export const historyList = actionRef("history.list", {
  description:
    "List local harness sessions discovered on disk (managed and unmanaged), most recent first. Deduplicates shared homes (default limit 20).",
  input: z.object({
    harness: HarnessIdSchema.optional().describe("Filter to one harness installation id"),
    cwd: z.string().min(1).optional().describe("Filter by canonical working directory path"),
    since: z.number().int().nonnegative().optional().describe("Only sessions updated at or after epoch ms"),
    limit: z.number().int().positive().max(MAX_LIST_LIMIT).optional().describe("Max sessions per page (default 20, max 200)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    sessions: z.array(SessionListingSchema),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
    unreadable: z.array(z.object({ harness: HarnessIdSchema, reason: z.string() })).optional(),
  }),
});

export const historySearch = actionRef("history.search", {
  description:
    "Search local harness session transcripts for case-insensitive keyword matches with snippets and locators (default limit 10, max 200). Pass session to search one transcript, or omit session to search across all sessions (optionally filtered by harness, cwd, since, or kind).",
  input: SearchQuerySchema.extend({
    session: SessionIdSchema.optional().describe("Native session ref ({ harness, native }); omit to search across all sessions"),
    harness: HarnessIdSchema.optional().describe("Filter cross-session search to one harness installation id"),
    cwd: z.string().min(1).optional().describe("Filter cross-session search by working directory path"),
    since: z.number().int().nonnegative().optional().describe("Filter cross-session search to sessions active at or after epoch ms"),
  })
    .refine((input) => input.offset === undefined || input.cursor === undefined, "offset and cursor cannot be combined")
    .refine(
      (input) =>
        input.session === undefined ||
        (input.harness === undefined && input.cwd === undefined && input.since === undefined),
      "harness, cwd, and since apply only to cross-session search (omit session)",
    ),
  output: z.object({
    matches: z.array(SearchMatchSchema),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
    coverage: CoverageSchema.optional(),
    unreadable: z.array(z.object({ harness: HarnessIdSchema, reason: z.string() })).optional(),
    pendingIndex: z.number().int().positive().optional(),
  }),
});

export const historyRead = actionRef("history.read", {
  description:
    "Read a local harness session transcript by native ref without journal storage. Defaults to digest (4000-token budget); pass mode=\"full\", window, from, or atLocator for raw text.",
  input: readInput(SessionIdSchema.describe("Native session ref ({ harness, native })")),
  output: ReadAnswerSchema,
});

/** Reference accepted by `history.readRange`: `{ harness, native }` or `"<harness> <native>"`. */
export const HistoryRangeRefSchema = z.union([SessionIdSchema, z.string().min(1).max(256)]);
export type HistoryRangeRef = z.output<typeof HistoryRangeRefSchema>;

/** Normalized speaker/actor role of an entry returned by `history.readRange`. */
export const HistoryRangeRoleSchema = z.enum(["user", "assistant", "tool", "system", "unknown"]);
export type HistoryRangeRole = z.output<typeof HistoryRangeRoleSchema>;

/** Exact UTF-8 byte-slice verification metadata when reading a single entry range. */
export const HistoryRangeSliceSchema = z.strictObject({
  startByte: z.int().nonnegative(),
  endByte: z.int().positive(),
  totalBytes: z.int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type HistoryRangeSlice = z.output<typeof HistoryRangeSliceSchema>;

/** One deterministic normalized transcript entry in a verified snapshot range. */
export const HistoryRangeEntrySchema = z.strictObject({
  stableId: z.string().min(1).max(256),
  ord: z.int().nonnegative(),
  role: HistoryRangeRoleSchema,
  kind: SessionRecordKindSchema,
  locator: LocatorSchema,
  groupIndex: z.int().nonnegative(),
  at: z.int().nonnegative().nullable(),
  text: z.string(),
  byteLength: z.int().nonnegative(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  complete: z.boolean(),
  truncated: z.literal(true).optional(),
  totalBytes: z.int().nonnegative().optional(),
  readHint: z.string().min(1).optional(),
  slice: HistoryRangeSliceSchema.optional(),
});
export type HistoryRangeEntry = z.output<typeof HistoryRangeEntrySchema>;

/** Input to `history.readRange`: snapshot range `[after, through)` or single-entry UTF-8 byte slice. */
export const HistoryReadRangeInputSchema = z.strictObject({
  ref: HistoryRangeRefSchema.describe("Session ref as { harness, native } or \"<harness> <native>\""),
  incarnation: z.string().min(1).max(256).optional().describe("Expected transcript incarnation fingerprint"),
  after: z.int().nonnegative().default(0).describe("Inclusive start ordinal (0-based)"),
  through: z.int().nonnegative().optional().describe("Exclusive upper ordinal bound (defaults to complete prefix)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
  limit: z.int().positive().max(200).default(50).describe("Max entries per page (default 50, max 200)"),
  maxBytes: z.int().min(MIN_READ_MAX_BYTES).max(MAX_READ_MAX_BYTES).default(32_768).describe("Max UTF-8 text bytes per page"),
  includeThinking: z.boolean().default(false).describe("Include thinking entries (default false)"),
  includeUnknown: z.boolean().default(false).describe("Include unknown entries (default false)"),
  entryOrd: z.int().nonnegative().optional().describe("Exact entry ordinal for UTF-8 byte-range citation read"),
  startByte: z.int().nonnegative().optional().describe("Inclusive UTF-8 start byte offset for entryOrd"),
  endByte: z.int().positive().optional().describe("Exclusive UTF-8 end byte offset for entryOrd"),
});
export type HistoryReadRangeInput = z.output<typeof HistoryReadRangeInputSchema>;

/** Output of `history.readRange`: anchored incarnation, prefix digests, ordered entries, and coverage quality. */
export const HistoryReadRangeOutputSchema = z.strictObject({
  incarnation: z.string().min(1).max(256),
  incarnationChanged: z.boolean().optional(),
  after: z.int().nonnegative(),
  through: z.int().nonnegative(),
  totalEntries: z.int().nonnegative(),
  afterDigest: z.string().regex(/^[a-f0-9]{64}$/),
  prefixDigest: z.string().regex(/^[a-f0-9]{64}$/),
  quality: z.enum(["verified", "limited"]),
  reason: z.string().min(1).max(240).optional(),
  coverage: CoverageSchema.optional(),
  entries: z.array(HistoryRangeEntrySchema),
  nextCursor: z.string().min(1).max(2048).optional(),
});
export type HistoryReadRangeOutput = z.output<typeof HistoryReadRangeOutputSchema>;

export const historyReadRange = actionRef("history.readRange", {
  description:
    "Read a stable, digest-anchored ordinal range or UTF-8 byte slice of a session transcript with incarnation detection and completeness metadata.",
  input: HistoryReadRangeInputSchema,
  output: HistoryReadRangeOutputSchema,
});
