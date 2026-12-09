/**
 * What a compressed reading of a session is made of. Every entry names the record it came from
 * (`source`): its locator, so the whole of it can be read again, and a digest of it, so a reader can
 * tell the record is still the one that was compressed.
 */

import { z } from "zod";

import { ChecklistItemSchema, LocatorSchema, SessionIdSchema, SessionRecordSchema, ToolCategorySchema } from "@niwa-labs/harness";

/** How much of a session a reading keeps. */
export const DigestModeSchema = z.enum(["full", "digest", "brief"]);
export type DigestMode = z.output<typeof DigestModeSchema>;

/** The record an entry came from. */
export const SourceSchema = z.object({
  locator: LocatorSchema,
  /** The first twelve hex digits of the SHA-256 of the record as the reading side gave it. */
  digest: z.string().regex(/^[0-9a-f]{12}$/),
});
export type Source = z.output<typeof SourceSchema>;

/** How a tool call ended: `pending` while its result is not in what was read. */
export const CallStatusSchema = z.enum(["done", "failed", "pending"]);
export type CallStatus = z.output<typeof CallStatusSchema>;

const ChecklistProgressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  items: z.array(ChecklistItemSchema),
});

/** Field names supported for chunked reading of oversized transcript entries. */
export const ReadFieldSchema = z.enum(["text", "input", "output", "summary", "raw"]);
export type ReadField = z.output<typeof ReadFieldSchema>;

/** Continuation pointer for reading a truncated field in UTF-8 chunks via `session.read`/`history.read`. */
export const ReadFullHintSchema = z.object({
  atLocator: LocatorSchema,
  groupIndex: z.number().int().nonnegative().optional(),
  field: ReadFieldSchema,
  offsetBytes: z.number().int().nonnegative(),
});
export type ReadFullHint = z.output<typeof ReadFullHintSchema>;

const TruncationFields = {
  truncated: z.literal(true).optional(),
  locator: LocatorSchema.optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readFull: ReadFullHintSchema.optional(),
};

/** One entry of a digest. */
export const DigestEntrySchema = z.discriminatedUnion("kind", [
  /** What the person said, without what the harness wrapped around it. */
  z.object({ kind: z.literal("user"), text: z.string(), source: SourceSchema.optional(), ...TruncationFields }),
  /** What the agent said. */
  z.object({ kind: z.literal("assistant"), text: z.string(), source: SourceSchema.optional(), ...TruncationFields }),
  /** What the agent thought; a sealed thought has no text. */
  z.object({ kind: z.literal("thinking"), text: z.string(), redacted: z.boolean(), source: SourceSchema.optional(), ...TruncationFields }),
  /**
   * A tool call on one line: what it does, what it is about, how it ended, its arguments cut short,
   * and its result cut in the middle. Paths are written once and referred to by the file index after.
   */
  z.object({
    kind: z.literal("tool"),
    callId: z.string().min(1),
    category: ToolCategorySchema,
    name: z.string().min(1),
    target: z.string().optional(),
    args: z.string().optional(),
    status: CallStatusSchema,
    result: z.string().optional(),
    source: SourceSchema.optional(),
    /** The record of the result, when it was read. */
    resultSource: SourceSchema.optional(),
    ...TruncationFields,
  }),
  /** The result of a call made before what was read. */
  z.object({
    kind: z.literal("result"),
    callId: z.string().min(1),
    status: CallStatusSchema,
    result: z.string().optional(),
    source: SourceSchema.optional(),
    ...TruncationFields,
  }),
  z.object({ kind: z.literal("compaction"), summary: z.string(), source: SourceSchema.optional(), ...TruncationFields }),
  z.object({ kind: z.literal("checklist"), ...ChecklistProgressSchema.shape, source: SourceSchema.optional(), ...TruncationFields }),
  z.object({
    kind: z.literal("permission"),
    tool: z.string().optional(),
    outcome: z.enum(["allowed", "denied", "unanswered"]),
    source: SourceSchema.optional(),
  }),
  z.object({ kind: z.literal("nested"), child: SessionIdSchema, source: SourceSchema.optional() }),
]);
export type DigestEntry = z.output<typeof DigestEntrySchema>;

/** A message with optional provenance and truncation continuation metadata. */
const SaidSchema = z.object({
  text: z.string(),
  source: SourceSchema.optional(),
  ...TruncationFields,
});

/** A session in brief: what was asked, what was answered, what was changed and how far it got. */
export const BriefSchema = z.object({
  /** The person's messages. */
  asked: z.array(SaidSchema),
  /** The last message of the agent in each turn. */
  answered: z.array(SaidSchema),
  /**
   * The last message of the agent in a turn that goes on past what was read: the turn's answer
   * unless more follows, which the next window shows. Absent when what was read ends a turn.
   */
  tentative: SaidSchema.optional(),
  /** The paths edit calls named, each once, left out when the call's result says it failed. */
  changed: z.array(z.string()),
  /** How many calls of each category were made. */
  calls: z.partialRecord(ToolCategorySchema, z.number().int().positive()),
  /** How many calls failed. */
  failed: z.number().int().nonnegative(),
  /** The agent's checklist as it last stood, when it kept one. */
  checklist: ChecklistProgressSchema.optional(),
  /**
   * Where the session stands: `answered` when the agent spoke last, `working` when a call or a
   * message waits for it, `empty` when nothing was read.
   */
  outcome: z.enum(["answered", "working", "empty"]),
});
export type Brief = z.output<typeof BriefSchema>;

/** A reading in one of the modes. */
export const DigestViewSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("full"), records: z.array(SessionRecordSchema) }),
  z.object({ mode: z.literal("digest"), entries: z.array(DigestEntrySchema) }),
  z.object({ mode: z.literal("brief"), brief: BriefSchema }),
]);
export type DigestView = z.output<typeof DigestViewSchema>;
