/**
 * Pure browser-safe Zod schemas and typed action contracts shared between
 * `@niwa-labs/sessions` host actions and its Cockpit UI.
 */

import { z } from "zod";

import { Address, JsonSchemaValue, actionRef, getRef, idSchema } from "@niwa-labs/core";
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

/** Aggregated token, cache, and USD spend totals across turns that reported usage. */
export const UsageTotalsSchema = z.object({
  turns: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedRead: z.number().int().nonnegative(),
  cachedWrite: z.number().int().nonnegative(),
  thought: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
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
  /**
   * A readable title: the harness's own name or summary of the session, else its first message
   * from a person, trimmed to about 60 characters. Absent when neither is known.
   */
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
export const SESSION_LIST_DEFAULT = 100;
/** The most sessions one page may hold: a page must stay far below the wire line limit. */
export const SESSION_LIST_MAX = 500;

export const sessionList = actionRef("session.list", {
  description: "Lists the sessions niwa knows about, most recently active first and a page at a time (`nextCursor` gives the next page), each with a readable title when one is known, and whom each serves.",
  input: z.object({
    /** Only sessions of this harness. */
    harness: z.string().min(1).optional(),
    /** Only sessions in this working directory. */
    cwd: z.string().min(1).optional(),
    managedOnly: z.boolean().describe("List only sessions that niwa started, using its own catalog.").optional(),
    limit: z.number().int().positive().max(SESSION_LIST_MAX).describe(`How many sessions one page holds; ${SESSION_LIST_DEFAULT} when not said.`).optional(),
    cursor: z.string().min(1).describe("The `nextCursor` of the previous page: the page that follows it. Keep the other fields the same.").optional(),
  }),
  output: z.object({
    /** One page of the sessions, the most recently active first. */
    sessions: z.array(SessionEntrySchema),
    /** How many sessions match in all, across every page. */
    total: z.number().int().nonnegative(),
    /** Pass as `cursor` to get the next page; absent on the last page. */
    nextCursor: z.string().min(1).optional(),
    /** Says that the page is not the whole list, and how to get the rest; absent on the last page. */
    hint: z.string().optional(),
    /** The attachments of the listed sessions, each with its source. */
    belongings: z.array(BelongingSchema),
    unreadable: z.array(UnreadableSchema),
  }),
});

export const sessionGet = getRef("session.get", {
  kind: "session",
  noun: "session niwa started",
  detail: "It says the harness and the harness's own id of the session, its state, and whom it serves.",
  entity: SessionEntrySchema.extend({
    id: NiwaSessionIdSchema,
    /** Whom the session serves, each with its source. */
    belongings: z.array(BelongingSchema),
  }),
});

export const sessionBelong = actionRef("session.belong", {
  description: "Says whom a session serves: the address it belongs to, with the source of the choice. The same session and the same address are one belonging, however many times it is said.",
  input: z.object({
    /** The session that serves this address. */
    session: SessionRefInput,
    /** Whom the session serves. */
    to: Address,
    /** Where the attachment came from. */
    source: z.literal("explicit"),
  }),
  output: z.object({
    session: z.string().min(1),
    to: Address,
    source: z.literal("explicit"),
    /** True when the belonging was already written and nothing new was said. */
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

const StoredEventFields = {
  locator: LocatorSchema,
  at: z.number().int().nonnegative().optional(),
  incomplete: z.boolean().default(false),
  reanchored: z.literal(true).optional(),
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

export const DigestModeSchema = z.enum(["full", "digest", "brief"]);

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

export const DigestEntrySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user"), text: z.string(), source: SourceSchema }),
  z.object({ kind: z.literal("assistant"), text: z.string(), source: SourceSchema }),
  z.object({ kind: z.literal("thinking"), text: z.string(), redacted: z.boolean(), source: SourceSchema }),
  z.object({
    kind: z.literal("tool"),
    callId: z.string().min(1),
    category: ToolCategorySchema,
    name: z.string().min(1),
    target: z.string().optional(),
    args: z.string().optional(),
    status: CallStatusSchema,
    result: z.string().optional(),
    source: SourceSchema,
    resultSource: SourceSchema.optional(),
  }),
  z.object({
    kind: z.literal("result"),
    callId: z.string().min(1),
    status: CallStatusSchema,
    result: z.string().optional(),
    source: SourceSchema,
  }),
  z.object({ kind: z.literal("compaction"), summary: z.string(), source: SourceSchema }),
  z.object({ kind: z.literal("checklist"), ...ChecklistProgressSchema.shape, source: SourceSchema }),
  z.object({
    kind: z.literal("permission"),
    tool: z.string().optional(),
    outcome: z.enum(["allowed", "denied", "unanswered"]),
    source: SourceSchema,
  }),
  z.object({ kind: z.literal("nested"), child: SessionIdSchema, source: SourceSchema }),
]);

const SaidSchema = z.object({ text: z.string(), source: SourceSchema });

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
  files: FileIndexSchema,
  omitted: z.number().int().nonnegative(),
  restarted: z.boolean(),
});

const readFields = {
  from: z.string().min(1).optional(),
  window: z
    .object({
      limit: z.number().int().positive().max(250),
      before: z.string().min(1).optional(),
    })
    .describe(
      "Return limit records immediately before the given locator, or from the end of the transcript, widened to take in every record of the locator the page starts in: a page never splits one, so more than limit may come back. Cannot be combined with from.",
    )
    .optional(),
  mode: DigestModeSchema.optional(),
  budget: z.number().int().positive().optional(),
  files: FileIndexSchema.optional(),
} as const;

export function readInput<Session extends z.ZodType>(session: Session) {
  return z
    .object({ session, ...readFields })
    .refine((input) => input.from === undefined || input.window === undefined, "from and window cannot be combined")
    .refine((input) => input.window === undefined || input.mode === undefined || input.mode === "full", "window reads records: it takes no digest or brief");
}

export const ReadAnswerSchema = z.object({
  records: z.array(SessionRecordSchema),
  coverage: CoverageSchema,
  page: z
    .object({
      hasEarlier: z.boolean(),
    })
    .optional(),
  digest: DigestReadSchema.optional(),
});

export const sessionRead = actionRef("session.read", {
  description: "Reads the transcript of a session through the harness's reading side. The transcript is never written into niwa's journal.",
  input: readInput(SessionRefInput),
  output: ReadAnswerSchema,
});

export const MAX_SEARCH_LIMIT = 200;

export const SearchQuerySchema = z.object({
  query: z.string().trim().min(1),
  limit: z.number().int().positive().max(MAX_SEARCH_LIMIT).optional(),
  offset: z.number().int().nonnegative().optional(),
});

export const SearchMatchSchema = z.object({
  index: z.number().int().nonnegative(),
  kind: z.string().min(1),
  locator: z.string().min(1),
  snippet: z.string(),
});

export const sessionSearch = actionRef("session.search", {
  description: "Searches the transcript of a session through the harness's reading side: the records that hold every word of the query, case aside, each with its index and a short snippet. The index is the one session records are counted by from the start, as agent.fetch-from-old fetches them.",
  input: SearchQuerySchema.extend({
    /** The session to search. */
    session: SessionRefInput,
  }),
  output: z.object({
    /** The records that matched, in the harness's order. */
    matches: z.array(SearchMatchSchema),
    /** True when there are more matches after these. */
    more: z.boolean(),
    /** How much of the session was actually read: a failed read is not "no matches". */
    coverage: CoverageSchema,
  }),
});

export const sessionRunning = actionRef("session.running", {
  description:
    "What is running now, one line each: the sessions niwa runs, the latest first. A session whose state cannot be known is reported as unknown, never as idle. With all, the sessions found on the machine that niwa does not run are listed too.",
  input: z.object({
    /** Only sessions of this harness. */
    harness: z.string().min(1).optional(),
    /** At most this many lines of each list. Default: 20. */
    limit: z.number().int().positive().optional(),
    /** Add the sessions found on the machine that niwa does not run: their state cannot be known. */
    all: z.boolean().optional(),
  }),
  output: z.object({
    /** `<session>  <last activity>  <model>  <title>`. */
    running: z.array(z.string()),
    /** The sessions whose state cannot be known right now, in the same form. */
    unknown: z.array(z.string()),
    /** How many sessions were left out of the two lists by the limit. */
    omitted: z.number().int().nonnegative(),
    unreadable: z.array(UnreadableSchema),
  }),
});

export const sessionTurnWait = actionRef("session.turn-wait", {
  description: "Wait for the exact turn named by a tracked session.send handle. A timeout leaves the turn running. Outside a workflow the default timeout is 30 seconds.",
  input: SessionTurnHandle.extend({ session: SessionRefInput, timeoutMs: TurnTimeout }),
  output: TurnWaitResult,
});

/** The most handles one group wait may hold: a wait is one answer, not a catalogue of the host. */
export const TURN_WAIT_MANY_MAX = 64;

export const sessionTurnWaitMany = actionRef("session.turn-wait-many", {
  description:
    "Wait for a group of tracked turns at once: until the first of them settles on any outcome (a failure settles it too), or until every one has. The answer names the entries that settled and the handles still pending, each by its index among the handles given and in their order, and whether the deadline ran out; one handle listed twice is answered twice, once per place. Nothing is sent, consumed or cancelled: a handle named pending, and one named done, can be waited for again. Every handle and the caller's right to it is checked before anything is reported, so one unknown handle refuses the whole call. A timeout is not an error: the turns keep running. Outside a workflow the default timeout is 30 seconds.",
  input: z.object({
    handles: z.array(SessionTurnHandle).min(1).max(TURN_WAIT_MANY_MAX),
    /** `first`: wake when any handle settles. `all`: wake when every handle has. */
    until: z.enum(["first", "all"]),
    timeoutMs: TurnTimeout,
  }),
  output: z.object({
    /** The handles that settled, in the order their handles were given, each with how its turn ended. */
    done: z.array(z.object({
      /** The index of the handle among the handles given. */
      index: z.number().int().nonnegative(),
      handle: SessionTurnHandle,
      result: TurnSettledResult,
    })),
    /** The handles still pending, in the order they were given. */
    pending: z.array(z.object({
      index: z.number().int().nonnegative(),
      handle: SessionTurnHandle,
    })),
    /** True when the deadline ran out before the wait was satisfied. */
    timedOut: z.boolean(),
  }),
});

export const sessionInterrupt = actionRef("session.interrupt", {
  description: "Interrupts the running turn of a session. It happens only on an explicit request, and only where the harness declares it can.",
  input: z.object({ session: SessionRefInput, workflowCleanup: z.boolean().optional() }),
  output: z.object({ interrupted: z.boolean() }),
});

export const sessionEnd = actionRef("session.end", {
  description:
    "Ends a session: a turn it runs is interrupted where the harness can, its process is let go where the harness holds one, and its end is written with the reason. A session that already ended is left as it is.",
  input: z.object({ session: SessionRefInput, reason: z.string().min(1), mark: z.string().optional(), workflowCleanup: z.boolean().optional() }),
  output: z.object({ ended: z.boolean() }),
});

export const sessionHandoff = actionRef("session.handoff", {
  description:
    "Transfers ownership of a workflow session from one run to another, detaching any live process and closing the previous run's session grant so the receiving run can reattach under its own grant.",
  input: z.object({
    session: SessionRefInput,
    fromRun: z.string().min(1),
    toRun: z.string().min(1),
  }),
  output: z.object({ transferred: z.boolean() }),
});

/** One open question of a session: the active question id, and the schema its answer must pass. */
export const OpenQuestionSchema = z.object({
  /** The id of the active question: what `submit-answer` takes as `question`. */
  request: z.string().min(1),
  /** The schema of the answer, as JSON Schema. `{}` when nothing says what it must pass. */
  schema: JsonSchemaValue,
});

export const sessionOpenQuestions = actionRef("session.open-questions", {
  description: "Lists the open questions of the session that a niwa MCP server with this mark serves, each with the schema its answer must pass. An unknown mark has none.",
  input: z.object({
    /** The mark the niwa MCP server was given in NIWA_SESSION_MARK. */
    mark: z.string().min(1),
  }),
  output: z.object({ questions: z.array(OpenQuestionSchema) }),
});
