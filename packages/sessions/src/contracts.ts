/**
 * Pure browser-safe Zod schemas and typed action contracts shared between
 * `@niwa-labs/sessions` host actions and its Cockpit UI.
 */

import { z } from "zod";

import { Address, FieldChunkSchema, JsonSchemaValue, actionRef, idSchema } from "@niwa-labs/core";
import type { Id } from "@niwa-labs/core";

/** The id niwa gives a session it started: `s-3fa9c2`. */
export const NiwaSessionIdSchema = idSchema("session");
export type NiwaSessionId = Id<"session">;

/** The id of a harness instance: `"claude-personal"`, `"mcode-work"`. */
export const HarnessIdSchema = z
  .string()
  .regex(/^\S+$/, "a harness id must be non-empty and contain no whitespace")
  .brand<"HarnessId">();
export type HarnessId = z.output<typeof HarnessIdSchema>;

/** The id the harness gave a session. Niwa issues no session ids of its own. */
export const NativeSessionIdSchema = z.string().min(1).brand<"NativeSessionId">();
export type NativeSessionId = z.output<typeof NativeSessionIdSchema>;

/** The identity of a session: the harness id and the id that harness gave it. */
export const SessionIdSchema = z.object({
  harness: HarnessIdSchema,
  native: NativeSessionIdSchema,
});
export type SessionId = z.output<typeof SessionIdSchema>;

/** The reading side's own opaque pointer into the harness's storage. */
export const LocatorSchema = z.string().min(1).brand<"Locator">();
export type Locator = z.output<typeof LocatorSchema>;

/** The model a session really runs, as the harness names it. */
export const ModelNameSchema = z.string().min(1).brand<"ModelName">();
export type ModelName = z.output<typeof ModelNameSchema>;

/** The name of a wire protocol, in the harness's own words. */
export const ProtocolNameSchema = z.string().min(1).brand<"ProtocolName">();
export type ProtocolName = z.output<typeof ProtocolNameSchema>;

/** The discriminator value of a wire protocol message. */
export const VariantNameSchema = z.string().brand<"VariantName">();
export type VariantName = z.output<typeof VariantNameSchema>;

/** Ambient workspace and user configuration isolation mode for a session. */
export const ContextModeSchema = z.enum(["isolated", "project", "owner"]);
export type ContextMode = z.output<typeof ContextModeSchema>;

/** What a tool call does, the same for every harness. */
export const ToolCategorySchema = z.enum(["shell", "read", "edit", "search", "web", "plan", "subagent", "mcp", "other"]);
export type ToolCategory = z.output<typeof ToolCategorySchema>;

/** The state of one item of a checklist. */
export const ChecklistStateSchema = z.enum(["pending", "active", "done"]);
export type ChecklistState = z.output<typeof ChecklistStateSchema>;

export const ChecklistItemSchema = z.object({
  text: z.string(),
  state: ChecklistStateSchema,
});
export type ChecklistItem = z.output<typeof ChecklistItemSchema>;

/** Who put a piece of text into a message that its sender did not write. */
export const InsertionOriginSchema = z.enum(["harness", "command", "hook", "niwa"]);
export type InsertionOrigin = z.output<typeof InsertionOriginSchema>;

/** A stretch of a message's text that was inserted, not written. */
export const InsertedRangeSchema = z
  .object({
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    origin: InsertionOriginSchema,
  })
  .refine((range) => range.to > range.from, "an inserted range is not empty");
export type InsertedRange = z.output<typeof InsertedRangeSchema>;

/** An image marker in a message or in the result of a tool. */
export const ImageMarkSchema = z.object({
  at: z.number().int().nonnegative(),
  mime: z.string().min(1).optional(),
});
export type ImageMark = z.output<typeof ImageMarkSchema>;

/** What the harness says it decided about a tool call without asking. */
export const PermissionMarkSchema = z.object({
  decision: z.enum(["allow", "deny"]).optional(),
  decidedBy: z.string().optional(),
  ruleKind: z.string().nullable().default(null),
  mode: z.string().optional(),
});
export type PermissionMark = z.output<typeof PermissionMarkSchema>;

/** What triggered a context compaction, when the harness reports it. */
export const CompactionTriggerSchema = z.enum(["auto", "manual", "overflow"]);
export type CompactionTrigger = z.output<typeof CompactionTriggerSchema>;

/** Connection state of one MCP server inside a session. */
export const McpServerStateSchema = z.enum(["pending", "connected", "failed", "needs-auth", "disabled"]);
export type McpServerState = z.output<typeof McpServerStateSchema>;

/** Latest status snapshot of one MCP server reported by a harness. */
export const McpServerStatusSchema = z.object({
  server: z.string().min(1),
  status: McpServerStateSchema,
  error: z.string().optional(),
  reason: z.string().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  source: z.string().optional(),
});
export type McpServerStatus = z.output<typeof McpServerStatusSchema>;

/** Aggregated token, cache, and USD spend totals across turns that reported usage. Zero optional counters may be omitted. */
export const UsageTotalsSchema = z.object({
  turns: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedRead: z.number().int().nonnegative().optional(),
  cachedWrite: z.number().int().nonnegative().optional(),
  thought: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});
export type UsageTotals = z.output<typeof UsageTotalsSchema>;

/** Token, cache, context-window and cost accounting for a turn, as reported by the harness. */
export const TurnUsageSchema = z.object({
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedRead: z.number().int().nonnegative().optional(),
  cachedWrite: z.number().int().nonnegative().optional(),
  thought: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  costUsd: z.number().nonnegative().optional(),
  model: ModelNameSchema.optional(),
  incomplete: z.boolean().optional(),
  scope: z.enum(["turn", "cumulative"]).optional(),
});
export type TurnUsage = z.output<typeof TurnUsageSchema>;

/** Machine-readable category of a failed turn across all harnesses. */
export const TurnFailureKindSchema = z.enum([
  "rate-limit",
  "overloaded",
  "auth",
  "quota",
  "context-limit",
  "provider",
  "harness",
  "transient",
  "box-refused",
]);
export type TurnFailureKind = z.output<typeof TurnFailureKindSchema>;

const CODE_MAX_LEN = 120;

/** A machine-readable failure reported by a harness for a turn. */
export const TurnFailureSchema = z.object({
  kind: TurnFailureKindSchema,
  retryAfterMs: z.number().int().nonnegative().optional(),
  code: z.string().min(1).max(CODE_MAX_LEN).optional(),
});
export type TurnFailure = z.output<typeof TurnFailureSchema>;

/** How a turn ended. */
export const TurnEnding = z.enum(["completed", "interrupted", "failed", "unknown"]);
export type TurnEnding = z.infer<typeof TurnEnding>;

/** How a tracked turn settled, with the exact semantics of `session.turn-wait`. */
export const TurnSettledResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), value: z.json(), usage: TurnUsageSchema.optional() }),
  z.object({ status: z.literal("handled") }),
  z.object({
    status: z.literal("ended"),
    how: TurnEnding.exclude(["completed"]),
    diagnostic: z.string().optional(),
    failure: TurnFailureSchema.optional(),
    usage: TurnUsageSchema.optional(),
  }),
  z.object({ status: z.literal("no-answer") }),
  z.object({ status: z.literal("invalid-answer") }),
]);

const TurnOperation = z.string().min(1);
const TurnNumber = z.number().int().positive();
export const TurnTimeout = z.number().int().nonnegative().max(2_147_483_647).optional();

export const SessionTurnHandle = z.object({
  session: z.string().min(1),
  operation: TurnOperation,
  turn: TurnNumber.optional(),
});

export const TurnWaitResult = z.discriminatedUnion("status", [
  ...TurnSettledResult.options,
  z.object({ status: z.literal("timed-out") }),
]);

/** Where a session belonging came from. */
export const BelongingSource = z.enum(["explicit", "insert", "directory", "judgement"]);
export type BelongingSource = z.infer<typeof BelongingSource>;

/** What niwa knows about a session's lifecycle state right now. */
export const SessionStateSchema = z.enum(["running", "idle", "ended", "unknown"]);
export type SessionState = z.infer<typeof SessionStateSchema>;

/**
 * The session an action is given: the id niwa gave it (`s-3fa9c2`) or any text that names one, such
 * as the start or the end of the id. A session niwa did not start has no such id: it is named by its
 * pair, `<harness> <native>` or `{ harness, native }`.
 */
export const SessionRefInput = z.union([
  z.string().min(1),
  z.object({ harness: z.string().min(1), native: z.string().min(1) }),
]);

/** One session, as the actions report it. */
export const SessionEntrySchema = z.object({
  /** The id niwa gave the session; absent for a session niwa did not start. */
  id: NiwaSessionIdSchema.optional(),
  /** The pointer: which harness, and which session of it, `<harness> <native>`. */
  ref: z.string().min(1),
  /** A readable title: the harness's own name or summary, else its first user message. */
  title: z.string().optional(),
  run: z.string().optional(),
  cwd: z.string().optional(),
  model: z.string().optional(),
  /** The reasoning effort chosen for this session, when set. */
  effort: z.string().optional(),
  /** Ambient workspace/user context isolation mode persisted for this session. */
  context: ContextModeSchema.optional(),
  startedAt: z.number().int().nonnegative().optional(),
  lastActivityAt: z.number().int().nonnegative().optional(),
  /** Aggregated token, cache and USD spend totals across turns of this session that reported usage. */
  usage: UsageTotalsSchema.optional(),
  /** Latest known connection status of MCP servers reported inside this session. */
  mcpServers: z.array(McpServerStatusSchema).optional(),
  /** What niwa knows about its state right now. */
  state: SessionStateSchema,
});
export type SessionEntry = z.output<typeof SessionEntrySchema>;

/** Whom a session serves: a record of its own, apart from the session. */
export const BelongingSchema = z.object({
  session: z.string().min(1),
  to: Address,
  source: BelongingSource,
});

/** A harness whose sessions could not be listed: its absence from the list proves nothing. */
export const UnreadableSchema = z.object({ harness: z.string().min(1), reason: z.string() });

/** How many sessions a page of `session.list` holds when no limit is said. */
export const SESSION_LIST_DEFAULT = 20;
/** The most sessions one page may hold. */
export const SESSION_LIST_MAX = 500;

export const sessionList = actionRef("session.list", {
  description:
    "List agent sessions known to Niwa, most recently active first. Deduplicates shared homes (default limit 20); use session.get for full diagnostics.",
  input: z.object({
    harness: z.string().min(1).optional().describe("Filter by harness installation id"),
    cwd: z.string().min(1).optional().describe("Filter by working directory path"),
    managedOnly: z.boolean().optional().describe("Only sessions launched by Niwa (default false)"),
    state: SessionStateSchema.optional().describe("Filter by session state (\"running\", \"idle\", \"ended\", \"unknown\")"),
    run: z.string().min(1).optional().describe("Filter by owning workflow run id (run-...)"),
    since: z.number().int().nonnegative().optional().describe("Only sessions active at or after epoch ms"),
    includeBelongings: z.boolean().optional().describe("Include session ownership bindings (default false)"),
    includeMcpServers: z.enum(["issues", "all"]).optional().describe("MCP server filter (\"issues\" default or \"all\")"),
    includeUsage: z.boolean().optional().describe("Include token and cost counters (default true)"),
    limit: z.number().int().positive().max(SESSION_LIST_MAX).optional().describe("Max sessions per page (default 20, max 500)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    sessions: z.array(SessionEntrySchema),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    hint: z.string().optional(),
    belongings: z.array(BelongingSchema).optional(),
    unreadable: z.array(UnreadableSchema).optional(),
  }),
});

export const sessionGet = actionRef("session.get", {
  description:
    "Read one managed session's harness, native ref, state, token usage, and MCP health by id or fragment. Pass detail for healthy MCP servers and belongings.",
  input: z.object({
    id: z.string().min(1).describe("Managed session id (s-...) or unique fragment"),
    detail: z.enum(["summary", "full"]).optional().describe("Include healthy MCP servers, zero counters, and belongings"),
  }),
  output: SessionEntrySchema.extend({
    id: NiwaSessionIdSchema,
    belongings: z.array(BelongingSchema).optional(),
  }),
});

export const sessionBelong = actionRef("session.belong", {
  description: "Bind a session to the owner, agent, or entity address it serves.",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    to: Address.describe("Owner, agent, or entity address served"),
    source: z.literal("explicit").describe("Provenance label for this binding"),
  }),
  output: z.object({
    session: z.string().min(1),
    to: Address,
    source: z.literal("explicit"),
    known: z.boolean(),
  }),
});

/** How much of a session was read: only `empty` says there is nothing. */
export const CoverageSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("not-scanned") }),
  z.object({ status: z.literal("empty") }),
  z.object({ status: z.literal("failed"), reason: z.string() }),
  z.object({ status: z.literal("unavailable"), reason: z.string() }),
]);

export const ReadFieldSchema = z.enum(["text", "input", "output", "summary", "raw"]);
export type ReadField = z.output<typeof ReadFieldSchema>;

export const ReadFullHintSchema = z.object({
  atLocator: LocatorSchema,
  groupIndex: z.number().int().nonnegative().optional(),
  field: ReadFieldSchema,
  offsetBytes: z.number().int().nonnegative(),
});
export type ReadFullHint = z.output<typeof ReadFullHintSchema>;

const StoredEventFields = {
  locator: LocatorSchema.optional(),
  at: z.number().int().nonnegative().optional(),
  incomplete: z.boolean().optional(),
  reanchored: z.literal(true).optional(),
  truncated: z.literal(true).optional(),
  groupIndex: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readFull: ReadFullHintSchema.optional(),
};

/** Stored transcript record kinds (mirrors `@niwa-labs/history/records` `SessionRecordSchema`). */
export const SessionRecordSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    text: z.string(),
    inserted: z.array(InsertedRangeSchema).optional(),
    images: z.array(ImageMarkSchema).optional(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("assistant"),
    text: z.string(),
    model: z.string().optional(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("thinking"),
    text: z.string(),
    redacted: z.boolean(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("tool-call"),
    callId: z.string().min(1),
    name: z.string().min(1),
    category: ToolCategorySchema,
    target: z.string().optional(),
    paths: z.array(z.string().min(1)).min(1).optional(),
    input: z.unknown().optional(),
    detail: z.string().optional(),
    permission: PermissionMarkSchema.optional(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("tool-result"),
    callId: z.string().min(1),
    name: z.string().optional(),
    category: ToolCategorySchema.optional(),
    output: z.unknown().optional(),
    ok: z.boolean().optional(),
    images: z.array(ImageMarkSchema).optional(),
    detail: z.string().optional(),
    permission: PermissionMarkSchema.optional(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("checklist"),
    callId: z.string().min(1).optional(),
    items: z.array(ChecklistItemSchema),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("permission"),
    callId: z.string().min(1).optional(),
    tool: z.string().min(1).optional(),
    category: ToolCategorySchema.optional(),
    outcome: z.enum(["allowed", "denied", "unanswered"]),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("compaction"),
    summary: z.string(),
    trigger: CompactionTriggerSchema.optional(),
    tokensBefore: z.number().int().nonnegative().optional(),
    tokensAfter: z.number().int().nonnegative().optional(),
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("nested"),
    child: SessionIdSchema,
    ...StoredEventFields,
  }),
  z.object({
    kind: z.literal("unknown"),
    protocol: ProtocolNameSchema.optional(),
    variant: VariantNameSchema.optional(),
    metadata: z.literal(true).optional(),
    ...StoredEventFields,
  }),
]);
export type SessionRecord = z.output<typeof SessionRecordSchema>;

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

export const DigestModeSchema = z.enum(["full", "digest", "brief"]);
export const ReadLocatorsSchema = z.enum(["edges", "all", "none"]);

export const IndexedFileSchema = z.object({
  id: z.number().int().positive(),
  path: z.string().min(1),
  changed: z.boolean(),
});

export const FileIndexSchema = z
  .object({ files: z.array(IndexedFileSchema) })
  .refine(
    ({ files }) => new Set(files.map((file) => file.id)).size === files.length && new Set(files.map((file) => file.path)).size === files.length,
    { message: "a file index holds each id and each path once" },
  );

export const SourceSchema = z.object({
  locator: LocatorSchema,
  digest: z.string().regex(/^[0-9a-f]{12}$/),
});

export const CallStatusSchema = z.enum(["done", "failed", "pending"]);

const ChecklistProgressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  items: z.array(ChecklistItemSchema),
});

const EntryTruncationFields = {
  truncated: z.literal(true).optional(),
  locator: LocatorSchema.optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readFull: ReadFullHintSchema.optional(),
};

export const DigestEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), text: z.string(), source: SourceSchema.optional(), ...EntryTruncationFields }),
  z.object({ kind: z.literal("assistant"), text: z.string(), source: SourceSchema.optional(), ...EntryTruncationFields }),
  z.object({ kind: z.literal("thinking"), text: z.string(), redacted: z.boolean(), source: SourceSchema.optional(), ...EntryTruncationFields }),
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
    resultSource: SourceSchema.optional(),
    ...EntryTruncationFields,
  }),
  z.object({
    kind: z.literal("result"),
    callId: z.string().min(1),
    status: CallStatusSchema,
    result: z.string().optional(),
    source: SourceSchema.optional(),
    ...EntryTruncationFields,
  }),
  z.object({ kind: z.literal("compaction"), summary: z.string(), source: SourceSchema.optional(), ...EntryTruncationFields }),
  z.object({ kind: z.literal("checklist"), ...ChecklistProgressSchema.shape, source: SourceSchema.optional(), ...EntryTruncationFields }),
  z.object({
    kind: z.literal("permission"),
    tool: z.string().optional(),
    outcome: z.enum(["allowed", "denied", "unanswered"]),
    source: SourceSchema.optional(),
  }),
  z.object({ kind: z.literal("nested"), child: SessionIdSchema, source: SourceSchema.optional() }),
]);

const SaidSchema = z.object({ text: z.string(), source: SourceSchema.optional(), ...EntryTruncationFields });

export const BriefSchema = z.object({
  asked: z.array(SaidSchema),
  answered: z.array(SaidSchema),
  tentative: SaidSchema.optional(),
  changed: z.array(z.string()),
  calls: z.partialRecord(ToolCategorySchema, z.number().int().positive()),
  failed: z.number().int().nonnegative(),
  checklist: ChecklistProgressSchema.optional(),
  outcome: z.enum(["answered", "working", "empty"]),
});

export const DigestReadSchema = z.object({
  view: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("digest"), entries: z.array(DigestEntrySchema) }),
    z.object({ mode: z.literal("brief"), brief: BriefSchema }),
  ]),
  next: LocatorSchema.nullable(),
  upto: LocatorSchema.nullable(),
  files: FileIndexSchema.optional(),
  filesReset: z.literal(true).optional(),
  omitted: z.number().int().nonnegative(),
  restarted: z.boolean(),
});

const readFields = {
  mode: DigestModeSchema.optional().describe("View mode (\"digest\" default, \"brief\", or \"full\")"),
  from: z.string().min(1).optional().describe("Continue forward after this locator (conflicts with window)"),
  window: z
    .object({
      limit: z.number().int().positive().max(250),
      before: z.string().min(1).optional(),
    })
    .describe("Backward slice ({ limit, before? }; conflicts with from/digest)")
    .optional(),
  limit: z.number().int().positive().max(250).optional().describe("Max records in full forward mode (default 20, max 250)"),
  budget: z
    .number()
    .int()
    .min(256)
    .max(40_000)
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
    .min(1_024)
    .max(65_536)
    .optional()
    .describe("Max UTF-8 page or chunk bytes (default 16384, max 65536)"),
} as const;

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

export const ReadAnswerSchema = z.object({
  records: z.array(SessionRecordSchema).optional(),
  coverage: CoverageSchema.optional(),
  page: z
    .object({
      hasEarlier: z.boolean(),
      before: z.string().min(1).optional(),
      hasLater: z.boolean().optional(),
      nextLocator: z.string().min(1).optional(),
    })
    .optional(),
  omittedUnknown: z.number().int().positive().optional(),
  digest: DigestReadSchema.optional(),
  chunk: FieldChunkSchema.optional(),
});

export const sessionRead = actionRef("session.read", {
  description:
    "Read a session transcript in digest, brief, or full mode. Defaults to digest (4000-token budget); pass mode=\"full\" (edge locators, limit 20), window, from, or atLocator for raw text.",
  input: readInput(SessionRefInput.describe("Session id (s-...) or { harness, native } ref")),
  output: ReadAnswerSchema,
});

export const MAX_SEARCH_LIMIT = 200;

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

export const SearchMatchSchema = z.object({
  session: SessionIdSchema.optional(),
  ref: z.string().min(1).optional(),
  sessionId: NiwaSessionIdSchema.optional(),
  title: z.string().optional(),
  cwd: z.string().optional(),
  at: z.number().int().nonnegative().optional(),
  index: z.number().int().nonnegative(),
  kind: z.string().min(1),
  locator: z.string().min(1),
  snippet: z.string(),
  truncated: z.literal(true).optional(),
  totalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
});

export const sessionSearch = actionRef("session.search", {
  description:
    "Search session transcripts for case-insensitive keyword matches with snippets and locators (default limit 10, max 200). Pass session to search one session, or omit session to search across all sessions (optionally filtered by harness, cwd, since, or kind).",
  input: SearchQuerySchema.extend({
    session: SessionRefInput.optional().describe("Session id (s-...) or { harness, native } ref; omit to search across all sessions"),
    harness: z.string().min(1).optional().describe("Filter cross-session search to one harness installation id"),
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
    unreadable: z.array(UnreadableSchema).optional(),
    pendingIndex: z.number().int().positive().optional(),
  }),
});

export const sessionRunning = actionRef("session.running", {
  description:
    "List currently active Niwa sessions (default limit 20, max 100). Pass all=true to include unmanaged local sessions.",
  input: z.object({
    harness: z.string().min(1).optional().describe("Filter by harness installation id"),
    all: z.boolean().optional().describe("Include unmanaged running sessions found on disk (default false)"),
    limit: z.number().int().positive().max(100).optional().describe("Max sessions returned (default 20, max 100)"),
  }),
  output: z.object({
    running: z.array(z.string()),
    unknown: z.array(z.string()).optional(),
    omitted: z.number().int().positive().optional(),
    unreadable: z.array(UnreadableSchema).optional(),
  }),
});

export const sessionTurnWait = actionRef("session.turn-wait", {
  description: "Wait for a tracked session turn handle to settle (default 30s outside workflows; timeout leaves turn running).",
  input: SessionTurnHandle.extend({
    session: SessionRefInput.describe("Session id (s-...) or {harness, native} from handle"),
    operation: TurnOperation.describe("Turn operation id from handle"),
    turn: TurnNumber.optional().describe("Turn sequence number from handle"),
    timeoutMs: TurnTimeout.describe("Wait timeout in ms (default 30000 outside workflows)"),
  }),
  output: TurnWaitResult,
});

/** Maximum handles accepted in one `session.turn-wait-many` batch. */
export const TURN_WAIT_MANY_MAX = 100;

export const sessionTurnWaitMany = actionRef("session.turn-wait-many", {
  description:
    "Wait for the first or all tracked turn handles in a batch (max 100) to settle, returning done and pending indices without cancelling.",
  input: z.object({
    handles: z
      .array(SessionTurnHandle)
      .min(1)
      .max(TURN_WAIT_MANY_MAX)
      .describe("Tracked handles ([{ session, operation, turn }], max 100)"),
    until: z.enum(["first", "all"]).describe("Settle condition (\"first\" or \"all\")"),
    timeoutMs: TurnTimeout.describe("Wait timeout in ms (default 30000 outside workflows)"),
  }),
  output: z.object({
    done: z.array(
      z.object({
        index: z.number().int().nonnegative(),
        handle: SessionTurnHandle.optional(),
        result: TurnSettledResult,
      }),
    ),
    pending: z.array(
      z.object({
        index: z.number().int().nonnegative(),
        handle: SessionTurnHandle.optional(),
      }),
    ),
    timedOut: z.boolean().optional(),
  }),
});

export const sessionInterrupt = actionRef("session.interrupt", {
  description: "Interrupt the active turn of a running session when supported by its harness.",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    workflowCleanup: z.boolean().optional().describe("Internal workflow cleanup flag"),
  }),
  output: z.object({ interrupted: z.boolean() }),
});

export const sessionCompact = actionRef("session.compact", {
  description:
    "Compact the conversation context of an idle session when supported by its harness (useful while prompt cache is warm).",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    customInstructions: z
      .string()
      .min(1)
      .max(4000)
      .optional()
      .describe("Optional guidance for what the compaction summary should preserve"),
  }),
  output: z.object({
    compacted: z.boolean(),
    summary: z.string().optional(),
    tokensBefore: z.number().int().nonnegative().optional(),
    tokensAfter: z.number().int().nonnegative().optional(),
  }),
});

export const sessionEnd = actionRef("session.end", {
  description: "End a session, interrupting any active turn, releasing its process, and recording the reason.",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    reason: z.string().min(1).describe("Audit reason for ending the session"),
    mark: z.string().optional().describe("Optional session MCP mark guard"),
    workflowCleanup: z.boolean().optional().describe("Internal workflow cleanup flag"),
  }),
  output: z.object({ ended: z.boolean() }),
});

export const sessionHandoff = actionRef("session.handoff", {
  description: "Transfer ownership and session grant of a managed session from one workflow run to another.",
  input: z.object({
    session: SessionRefInput.describe("Managed session id (s-...)"),
    fromRun: z.string().min(1).describe("Current owning run id (run-...)"),
    toRun: z.string().min(1).describe("Receiving run id (run-...)"),
  }),
  output: z.object({ transferred: z.boolean() }),
});

/** One open question of a session: the active question id, and the schema its answer must pass. */
export const OpenQuestionSchema = z.object({
  request: z.string().min(1),
  schema: JsonSchemaValue,
});

export const sessionOpenQuestions = actionRef("session.open-questions", {
  description: "List open structured-output questions and schemas pending for a session MCP mark (default limit 20).",
  input: z.object({
    mark: z.string().min(1).describe("Session MCP server mark token"),
    limit: z.number().int().positive().max(100).optional().describe("Max open questions per page (default 20, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    questions: z.array(OpenQuestionSchema),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
  }),
});

const MessageId = z.string().min(1).max(256);
const MessageShort = z.string().trim().min(1).max(240);
const MessageRev = z.int().positive();

/** Delivery status of a direct `session.message.send` request. */
export const SessionMessageStatusSchema = z.enum(["queued", "accepted", "not-sent", "possibly-sent"]);
export type SessionMessageStatus = z.output<typeof SessionMessageStatusSchema>;

/** Stored delivery state of a `session.message.send` request. */
export const SessionMessageSchema = z.strictObject({
  id: MessageId,
  source: MessageId,
  status: SessionMessageStatusSchema,
  receipt: MessageId.nullable(),
  reason: MessageShort.nullable(),
});
export type SessionMessage = z.output<typeof SessionMessageSchema>;

export const SessionMessageTargetInputSchema = z.strictObject({
  scope: MessageId.optional(),
  session: MessageId,
});

export const SessionMessageTargetOutputSchema = z.strictObject({
  source: MessageId,
  label: MessageShort,
  canMessage: z.boolean(),
  messageRev: MessageRev,
});

export const SessionMessageSendInputSchema = z.strictObject({
  scope: MessageId.optional(),
  key: z.string().uuid(),
  source: MessageId,
  messageRev: MessageRev,
  text: z.string().trim().min(1).max(4000),
});

export const SessionMessageStatusInputSchema = z.strictObject({
  scope: MessageId.optional(),
  id: MessageId,
});

export const sessionMessageTarget = actionRef("session.message.target", {
  description:
    "Resolve a stable incarnation-bound message target and current idle messageability for an existing session.",
  input: SessionMessageTargetInputSchema,
  output: SessionMessageTargetOutputSchema,
});

export const sessionMessageSend = actionRef("session.message.send", {
  description:
    "Send a one-shot owner message to an open, idle, interactive session target with strict idempotency and revision checks (never steers or cold-resumes).",
  input: SessionMessageSendInputSchema,
  output: SessionMessageSchema,
});

export const sessionMessageStatus = actionRef("session.message.status", {
  description: "Read the stored delivery status and receipt of an owner session.message.send request by id.",
  input: SessionMessageStatusInputSchema,
  output: SessionMessageSchema,
});
