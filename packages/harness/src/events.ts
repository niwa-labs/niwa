/**
 * Unified typed superset of session events across both live harness control streams and offline
 * transcript reads.
 *
 * Every harness adapter translates its native wire protocol (live) and its persisted session log
 * (offline) into this single vocabulary. Reading sides attach storage metadata (`locator`,
 * `incomplete`, `reanchored`) via `SessionRecord` / `StoredSessionEvent`, which is a strict
 * subtype of `SessionEvent` so post-processing code writes one handler `onEvent(event: SessionEvent)`
 * that works identically on live streams and offline history reads.
 */

import { z } from "zod";

import { JsonValueSchema } from "@niwa-labs/core";
import type { JsonValue } from "@niwa-labs/core";

import { TurnFailureSchema } from "./failure.ts";
import { GoalSchema } from "./goal.ts";
import { HarnessIdSchema } from "./instance.ts";
import { ChecklistItemSchema, ToolCategorySchema } from "./tools.ts";
import type { ToolCategory } from "./tools.ts";

/** The id the harness gave a session. Niwa issues no session ids of its own. */
export const NativeSessionIdSchema = z.string().min(1).brand<"NativeSessionId">();
export type NativeSessionId = z.output<typeof NativeSessionIdSchema>;

/** The identity of a session: the harness id and the id that harness gave it. */
export const SessionIdSchema = z.object({
  harness: HarnessIdSchema,
  native: NativeSessionIdSchema,
});
export type SessionId = z.output<typeof SessionIdSchema>;

export function sessionId(harness: SessionId["harness"], native: string): SessionId {
  return { harness, native: NativeSessionIdSchema.parse(native) };
}

export function sameSession(a: SessionId, b: SessionId): boolean {
  return a.harness === b.harness && a.native === b.native;
}

/**
 * The reading side's own pointer into the harness's storage, tied to the revision of the session
 * file it was taken from. Opaque to everyone else: only the side that issued it may look inside,
 * and it is not a cursor over niwa's journal.
 */
export const LocatorSchema = z.string().min(1).brand<"Locator">();
export type Locator = z.output<typeof LocatorSchema>;

/**
 * Who put a piece of text into a message that its sender did not write:
 *
 * - `harness`: the harness's own preamble, reminder or environment;
 * - `command`: a slash command and what it ran;
 * - `hook`: what a hook added;
 * - `niwa`: what niwa added.
 */
export const InsertionOriginSchema = z.enum(["harness", "command", "hook", "niwa"]);
export type InsertionOrigin = z.output<typeof InsertionOriginSchema>;

/** A stretch of a message's text that was inserted, not written: from `from` up to, not including, `to`, in UTF-16 units of the text. */
export const InsertedRangeSchema = z
  .object({
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    origin: InsertionOriginSchema,
  })
  .refine((range) => range.to > range.from, "an inserted range is not empty");
export type InsertedRange = z.output<typeof InsertedRangeSchema>;

/**
 * An image in a message or in the result of a tool. The image itself is not kept: only that it was
 * there, where, and its media type when the harness says it. `at` is where it stood in the content
 * the record keeps: for a user message, a UTF-16 offset in `text`; for a tool result, the index
 * among the blocks of `output` when that is a list of blocks (the image block itself is not in the
 * list, so `at` is where it would go back), else an offset in `output` as text.
 */
export const ImageMarkSchema = z.object({
  at: z.number().int().nonnegative(),
  mime: z.string().min(1).optional(),
});
export type ImageMark = z.output<typeof ImageMarkSchema>;

/**
 * What the harness says it decided about a tool call without asking: allow or deny, who decided
 * (a classifier, a rule, the mode, a hook, the user). The words of `decidedBy`, `ruleKind` and `mode`
 * are the harness's own and may grow, so they are kept as it says them. The harness's free-text
 * reason is not part of it: a session record carries no free text, and the schema drops it.
 */
export const PermissionMarkSchema = z.object({
  decision: z.enum(["allow", "deny"]).optional(),
  decidedBy: z.string().optional(),
  /** The kind of the rule that decided, `null` when no rule did; a mark without the key (an older build) reads as `null`. */
  ruleKind: z.string().nullable().default(null),
  mode: z.string().optional(),
});
export type PermissionMark = z.output<typeof PermissionMarkSchema>;

/**
 * The model a session really runs, as the harness names it: the answer the harness gave, never the
 * alias or the request. It is what a resume pins the session to.
 */
export const ModelNameSchema = z.string().min(1).brand<"ModelName">();
export type ModelName = z.output<typeof ModelNameSchema>;

/** The model a harness named; a name that is empty is no name. */
export function modelName(value: string): ModelName {
  return ModelNameSchema.parse(value);
}

/** The name of a wire protocol, in the harness's own words: `codex app-server`. */
export const ProtocolNameSchema = z.string().min(1).brand<"ProtocolName">();
export type ProtocolName = z.output<typeof ProtocolNameSchema>;

/** The value of the discriminator of a message in a wire protocol (a method, a type): what a build of niwa knows or does not. */
export const VariantNameSchema = z.string().brand<"VariantName">();
export type VariantName = z.output<typeof VariantNameSchema>;

/**
 * How a turn ended, as far as the harness knows: `completed` (its result says it finished), `failed`
 * (the harness refused it or reported an error for it), `unknown` (the connection went, or the
 * harness did not answer, so nobody knows what became of it). A harness that says none leaves it out.
 */
export const TurnOutcomeSchema = z.enum(["completed", "failed", "unknown"]);
export type TurnOutcome = z.output<typeof TurnOutcomeSchema>;

/**
 * Token, cache, context-window and cost accounting for a turn, as reported by the harness.
 * `scope` distinguishes per-turn deltas (`"turn"`) from running session totals (`"cumulative"`).
 */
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

/** What triggered a context compaction, when the harness reports it. */
export const CompactionTriggerSchema = z.enum(["auto", "manual", "overflow"]);
export type CompactionTrigger = z.output<typeof CompactionTriggerSchema>;

/** Lifecycle phase of a subagent reported through `SessionEvent("subagent")`. */
export const SubagentPhaseSchema = z.enum(["started", "updated", "finished"]);
export type SubagentPhase = z.output<typeof SubagentPhaseSchema>;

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

// ---------------------------------------------------------------------------
// Content & tool event kinds (shared between live streams and offline reads)
// ---------------------------------------------------------------------------

export const UserEventSchema = z.object({
  kind: z.literal("user"),
  at: z.number().int().nonnegative().optional(),
  text: z.string(),
  /**
   * The stretches of `text` somebody other than the person put there. Absent when the reader cannot
   * tell what is inserted; present, even empty, it is the whole truth: everything outside the ranges
   * is what the person said.
   */
  inserted: z.array(InsertedRangeSchema).optional(),
  /** The images the message held, where they stood. */
  images: z.array(ImageMarkSchema).optional(),
});
export type UserEvent = z.output<typeof UserEventSchema>;

export const AssistantEventSchema = z.object({
  kind: z.literal("assistant"),
  at: z.number().int().nonnegative().optional(),
  text: z.string(),
  model: z.string().optional(),
  /** Identifier of the model response round that produced this message, when exposed. */
  roundId: z.string().min(1).optional(),
  /** Protocol/provider response identifier for this message, when exposed. */
  responseId: z.string().min(1).optional(),
  /** 1-based ordinal of the model response round within the turn, when known. */
  roundOrdinal: z.number().int().positive().optional(),
  /** Whether this assistant message marks the final response of its turn, when known. */
  final: z.boolean().optional(),
});
export type AssistantEvent = z.output<typeof AssistantEventSchema>;

/** What the model thought before it answered; a thought the harness keeps sealed has no text. */
export const ThinkingEventSchema = z.object({
  kind: z.literal("thinking"),
  at: z.number().int().nonnegative().optional(),
  text: z.string(),
  redacted: z.boolean(),
});
export type ThinkingEvent = z.output<typeof ThinkingEventSchema>;

/**
 * A tool call observed live or read from a transcript.
 *
 * Carries both the harness's native tool `name` and the normalized `category: ToolCategory`.
 * Optional fields (`callId`, `target`, `paths`, `input`, `detail`, `permission`) are honestly
 * omitted when the wire protocol or log does not expose them.
 */
export const ToolCallEventSchema = z.object({
  kind: z.literal("tool-call"),
  at: z.number().int().nonnegative().optional(),
  /** The harness's id of the call, so its result can be paired with it, when exposed. */
  callId: z.string().min(1).optional(),
  /** Identifier of the model response round that issued this tool call, when exposed. */
  roundId: z.string().min(1).optional(),
  /** Protocol/provider response identifier that issued this tool call, when exposed. */
  responseId: z.string().min(1).optional(),
  /** 1-based ordinal of the model response round within the turn, when known. */
  roundOrdinal: z.number().int().positive().optional(),
  /** The harness's own name of the tool. */
  name: z.string().min(1),
  /** What the call does, in the words every harness shares. */
  category: ToolCategorySchema,
  /** The path, command, pattern, address or task the call is about, when the kind can tell. */
  target: z.string().optional(),
  /**
   * Every path an edit call names, when the kind can tell them all (one patch may change several
   * files); `target` is the first of them. Absent when the call names at most `target`.
   */
  paths: z.array(z.string().min(1)).min(1).optional(),
  input: JsonValueSchema.optional(),
  /** Short protocol diagnostic label, when supplied by a live control stream. */
  detail: z.string().optional(),
  /** The decision on this tool call the harness made by itself, when it says so. */
  permission: PermissionMarkSchema.optional(),
});
export type ToolCallEvent = z.output<typeof ToolCallEventSchema>;

/**
 * The result of a tool call observed live or read from a transcript.
 *
 * Optional fields (`callId`, `name`, `category`, `output`, `ok`, `images`, `detail`, `permission`)
 * are honestly omitted when the protocol or log does not expose them.
 */
export const ToolResultEventSchema = z.object({
  kind: z.literal("tool-result"),
  at: z.number().int().nonnegative().optional(),
  callId: z.string().min(1).optional(),
  /** Identifier of the model response round that owned this tool call, when exposed. */
  roundId: z.string().min(1).optional(),
  /** Protocol/provider response identifier that owned this tool call, when exposed. */
  responseId: z.string().min(1).optional(),
  /** 1-based ordinal of the model response round within the turn, when known. */
  roundOrdinal: z.number().int().positive().optional(),
  name: z.string().optional(),
  category: ToolCategorySchema.optional(),
  output: JsonValueSchema.optional(),
  ok: z.boolean().optional(),
  /** The images the result held, taken out of `output`, where they stood. */
  images: z.array(ImageMarkSchema).optional(),
  detail: z.string().optional(),
  permission: PermissionMarkSchema.optional(),
});
export type ToolResultEvent = z.output<typeof ToolResultEventSchema>;

/**
 * The agent's checklist of its work, whole, as an update left it. `callId` names the tool call
 * that made the update, when a call did.
 */
export const ChecklistEventSchema = z.object({
  kind: z.literal("checklist"),
  at: z.number().int().nonnegative().optional(),
  callId: z.string().min(1).optional(),
  items: z.array(ChecklistItemSchema),
});
export type ChecklistEvent = z.output<typeof ChecklistEventSchema>;

/**
 * A tool call that asked for permission, as the harness recorded it, and what became of it:
 * `allowed`, `denied`, or `unanswered` when the transcript holds no answer.
 */
export const PermissionEventSchema = z.object({
  kind: z.literal("permission"),
  at: z.number().int().nonnegative().optional(),
  callId: z.string().min(1).optional(),
  /** The harness's own name of the tool. */
  tool: z.string().min(1).optional(),
  category: ToolCategorySchema.optional(),
  outcome: z.enum(["allowed", "denied", "unanswered"]),
});
export type PermissionEvent = z.output<typeof PermissionEventSchema>;

/**
 * The harness compacted the session's context (either reported live or stored in a transcript).
 * A harness that only reports the boundary leaves `summary` out; one that exposes its summary
 * or token counts supplies them here.
 */
export const CompactionEventSchema = z.object({
  kind: z.literal("compaction"),
  at: z.number().int().nonnegative().optional(),
  summary: z.string().optional(),
  trigger: CompactionTriggerSchema.optional(),
  tokensBefore: z.number().int().nonnegative().optional(),
  tokensAfter: z.number().int().nonnegative().optional(),
});
export type CompactionEvent = z.output<typeof CompactionEventSchema>;

/** The harness spawned a session inside this one. */
export const NestedEventSchema = z.object({
  kind: z.literal("nested"),
  at: z.number().int().nonnegative().optional(),
  child: SessionIdSchema,
});
export type NestedEvent = z.output<typeof NestedEventSchema>;

/**
 * An unfamiliar wire message or transcript record, preserved with its raw payload and never treated
 * as a crash. Live unknown protocol variants carry `protocol` and `variant`; offline transcript
 * records may carry `metadata: true` when identified as technical metadata.
 */
export const UnknownEventSchema = z.object({
  kind: z.literal("unknown"),
  at: z.number().int().nonnegative().optional(),
  /** The wire protocol the message came in, when observed on a live control stream. */
  protocol: ProtocolNameSchema.optional(),
  /** The value of the message's discriminator that this build of niwa does not know. */
  variant: VariantNameSchema.optional(),
  raw: z.unknown(),
  /** Identified as technical metadata by the harness reader. Kept for full and raw reads. */
  metadata: z.literal(true).optional(),
});
export type UnknownEvent = z.output<typeof UnknownEventSchema>;

// ---------------------------------------------------------------------------
// Live lifecycle & telemetry event kinds
// ---------------------------------------------------------------------------

export const TurnStartedEventSchema = z.object({
  kind: z.literal("turn-started"),
  turn: z.number().int().positive(),
  at: z.number().int().nonnegative().optional(),
});
export type TurnStartedEvent = z.output<typeof TurnStartedEventSchema>;

export const TurnEndedEventSchema = z.object({
  kind: z.literal("turn-ended"),
  turn: z.number().int().positive(),
  at: z.number().int().nonnegative().optional(),
  outcome: TurnOutcomeSchema.optional(),
  /** Safe diagnostic supplied by the harness when a turn reports an error. */
  diagnostic: z.string().optional(),
  failure: TurnFailureSchema.optional(),
  /** Token, cache, context-window and cost accounting for this turn, when the harness reports it. */
  usage: TurnUsageSchema.optional(),
  /** What the harness's process wrote to its stderr, when the turn failed: the journal keeps it as an artifact. */
  stderr: z.string().optional(),
  /** The final assistant answer from this turn, when the harness provides it. */
  answer: z.string().optional(),
  /** Read a fallback answer by a reference captured from this turn. Called only for tracked turns. */
  readAnswer: z.custom<() => Promise<string>>((value) => typeof value === "function").optional(),
});
export type TurnEndedEvent = z.output<typeof TurnEndedEventSchema>;

export const TurnDiscardedEventSchema = z.object({
  kind: z.literal("turn-discarded"),
  turn: z.number().int().positive(),
  at: z.number().int().nonnegative().optional(),
});
export type TurnDiscardedEvent = z.output<typeof TurnDiscardedEventSchema>;

export const ActivityEventSchema = z.object({
  kind: z.literal("activity"),
  at: z.number().int().nonnegative(),
  detail: z.string().optional(),
  /** The name of the tool the activity is associated with, when the harness says it. */
  tool: z.string().optional(),
  /** Normalized category of `tool`, when known. */
  category: ToolCategorySchema.optional(),
  /** The decision on a tool call the harness made by itself, when it says so. */
  permission: PermissionMarkSchema.optional(),
});
export type ActivityEvent = z.output<typeof ActivityEventSchema>;

/**
 * Claude Code's advisor (a stronger model it asks for a review) was called, or answered. The
 * answer is named by its kind, never by its text; the model is known only once it answered.
 */
export const AdvisorEventSchema = z.object({
  kind: z.literal("advisor"),
  at: z.number().int().nonnegative(),
  phase: z.enum(["started", "finished"]),
  callId: z.string().min(1),
  model: z.string().optional(),
  result: z.enum(["text", "redacted", "error"]).optional(),
  errorCode: z.string().optional(),
});
export type AdvisorEvent = z.output<typeof AdvisorEventSchema>;

/**
 * The harness named the model the session runs. A harness says it as soon as it knows, which
 * is after the start for the ones whose program names it with its first turn.
 */
export const ModelEventSchema = z.object({
  kind: z.literal("model"),
  model: ModelNameSchema,
  at: z.number().int().nonnegative().optional(),
});
export type ModelEvent = z.output<typeof ModelEventSchema>;

/**
 * The session's goal changed: a new snapshot, or `goal: null` when the goal was cleared.
 * `goalId` names the cleared goal when the harness said which one.
 */
export const GoalEventSchema = z.object({
  kind: z.literal("goal"),
  at: z.number().int().nonnegative(),
  goal: GoalSchema.nullable(),
  goalId: z.string().min(1).optional(),
});
export type GoalEvent = z.output<typeof GoalEventSchema>;

/** A subagent spawned, updated, or finished inside the session. */
export const SubagentEventSchema = z.object({
  kind: z.literal("subagent"),
  at: z.number().int().nonnegative(),
  phase: SubagentPhaseSchema,
  childId: z.string().min(1),
  parentCallId: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
});
export type SubagentEvent = z.output<typeof SubagentEventSchema>;

/** An MCP server inside the session changed connection state (started, connected, failed, needs auth, disabled). */
export const McpStatusEventSchema = z.object({
  kind: z.literal("mcp-status"),
  at: z.number().int().nonnegative(),
  server: z.string().min(1),
  status: McpServerStateSchema,
  error: z.string().optional(),
  reason: z.string().optional(),
  toolCount: z.number().int().nonnegative().optional(),
  source: z.string().optional(),
});
export type McpStatusEvent = z.output<typeof McpStatusEventSchema>;

// ---------------------------------------------------------------------------
// Unified superset schema & helpers
// ---------------------------------------------------------------------------

/** The single typed superset vocabulary for both live control streams and offline transcript reads. */
export const SessionEventSchema = z.discriminatedUnion("kind", [
  UserEventSchema,
  AssistantEventSchema,
  ThinkingEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  ChecklistEventSchema,
  PermissionEventSchema,
  CompactionEventSchema,
  NestedEventSchema,
  UnknownEventSchema,
  TurnStartedEventSchema,
  TurnEndedEventSchema,
  TurnDiscardedEventSchema,
  ActivityEventSchema,
  AdvisorEventSchema,
  ModelEventSchema,
  GoalEventSchema,
  SubagentEventSchema,
  McpStatusEventSchema,
]);
export type SessionEvent = z.output<typeof SessionEventSchema>;

/** The kind of a unified session event, by name. */
export type SessionEventKind = SessionEvent["kind"];

/**
 * A message as JSON, by its JSON text: what a harness put together from its parts may hold
 * `undefined` (no params), which JSON leaves out, and the message is not lost for it. A value that
 * has no JSON text (a cycle) reads as `null`.
 */
export function rawJson(value: unknown): JsonValue {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : JsonValueSchema.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The signs of life of a message that is not in niwa's snapshot of a protocol (the harness got
 * newer): the typed `unknown` event (carrying `protocol`, `variant`, and `raw`), which the sessions
 * plugin writes once for each variant, and an `activity` event so a session that keeps sending
 * unfamiliar messages is still recognized as alive.
 */
export function unknownVariantSigns(
  at: number,
  protocol: ProtocolName,
  variant: VariantName,
  raw: unknown,
  detail: string = variant,
): [SessionEvent, SessionEvent] {
  return [
    { kind: "unknown", at, protocol, variant, raw: rawJson(raw) },
    { kind: "activity", at, detail },
  ];
}

/** Aggregated tool-call counts by normalized category and native name, plus tool-result outcomes. */
export const ToolSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  byCategory: z.partialRecord(ToolCategorySchema, z.number().int().positive()),
  byName: z.record(z.string(), z.number().int().positive()),
  results: z.object({
    total: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
});
export type ToolSummary = z.output<typeof ToolSummarySchema>;

/**
 * Count tool calls by normalized `ToolCategory` and native `name`, plus tool result outcomes,
 * over any iterable of `SessionEvent`s (works identically on live streams and offline `SessionRecord`s).
 */
export function toolSummary(events: Iterable<SessionEvent>): ToolSummary {
  let total = 0;
  const byCategory: Partial<Record<ToolCategory, number>> = {};
  const byName: Record<string, number> = {};
  let resultsTotal = 0;
  let succeeded = 0;
  let failed = 0;

  for (const event of events) {
    if (event.kind === "tool-call") {
      total += 1;
      byCategory[event.category] = (byCategory[event.category] ?? 0) + 1;
      byName[event.name] = (byName[event.name] ?? 0) + 1;
    } else if (event.kind === "tool-result") {
      resultsTotal += 1;
      if (event.ok === true) succeeded += 1;
      else if (event.ok === false) failed += 1;
    }
  }

  return {
    total,
    byCategory,
    byName,
    results: { total: resultsTotal, succeeded, failed },
  };
}
