/**
 * The control side: how niwa starts, steers and stops the sessions of a harness
 *. It owns the processes it starts and their termination.
 */

import { z } from "zod";

import { ArtifactRefSchema } from "@niwa-labs/core";
import type { Timestamp } from "@niwa-labs/core";

import type { SessionMode } from "./capabilities.ts";
import type { Posture } from "./confinement.ts";
import type { BoxProfile, BoxRequest } from "@niwa-labs/sandbox";
import type { OptionBlocks } from "./options.ts";
import type { SessionId } from "./reading.ts";
import type { ReverseHandler } from "./reverse.ts";

/** How often a prompt section changes, so plugins can contribute without breaking each other's cache. */
export const PromptTierSchema = z.enum(["constant", "stable", "volatile"]);
export type PromptTier = z.output<typeof PromptTierSchema>;

export const PromptSectionSchema = z.object({
  id: z.string().min(1),
  tier: PromptTierSchema,
  text: z.string(),
});
export type PromptSection = z.output<typeof PromptSectionSchema>;

export const PromptAttachmentKindSchema = z.enum(["image", "file"]);
export type PromptAttachmentKind = z.output<typeof PromptAttachmentKindSchema>;

export const PromptAttachmentSourceSchema = z.union([
  z.object({ path: z.string().min(1) }).strict(),
  z.object({ artifact: ArtifactRefSchema }).strict(),
  z.object({ base64: z.string().min(1), mime: z.string().min(1) }).strict(),
]);
export type PromptAttachmentSource = z.output<typeof PromptAttachmentSourceSchema>;

/** One multimodal attachment (image or file) sent alongside a prompt or turn message. */
export const PromptAttachmentSchema = z.object({
  kind: PromptAttachmentKindSchema,
  source: PromptAttachmentSourceSchema,
  name: z.string().min(1).optional(),
});
export type PromptAttachment = z.output<typeof PromptAttachmentSchema>;

/** A prompt is sections, in the order they are sent, with optional multimodal attachments. */
export const PromptSchema = z.object({
  sections: z.array(PromptSectionSchema),
  attachments: z.array(PromptAttachmentSchema).readonly().optional(),
});
export type Prompt = z.output<typeof PromptSchema>;

/** Plain text becomes one volatile section so downstream control code deals with sections only. */
export function promptFromText(text: string): Prompt {
  return { sections: [{ id: "prompt", tier: "volatile", text }] };
}

/**
 * Which niwa actions a session sees and which harness tools are switched off. The tool names are
 * the harness's own. A harness that cannot switch a tool off refuses the request with
 * `Unsupported`: a tool left on silently would be a promise broken.
 */
export interface VisibleActions {
  readonly actions: readonly string[];
  readonly disabledTools: readonly string[];
}

/** An allow-list of the harness's own tools: the names are the harness's own. */
export interface ToolAllowance {
  readonly allow: readonly string[];
}

/**
 * How much ambient workspace and user configuration a session reads at launch:
 *
 * - `isolated`: no user, project or local settings files, no user MCP servers; only what niwa passes.
 * - `project`: project settings (`.claude/settings.json`, `CLAUDE.md`) from the working directory,
 *   still no user or local settings and no user MCP servers.
 * - `owner`: the owner's own settings and MCP servers stand alongside whatever niwa passes.
 */
export const ContextModeSchema = z.enum(["isolated", "project", "owner"]);
export type ContextMode = z.output<typeof ContextModeSchema>;

/** The context mode a worker session uses when nothing says otherwise. */
export const DEFAULT_CONTEXT_MODE: ContextMode = "isolated";

/**
 * The tools a session may use, for its whole life:
 *
 * - `all`: the harness's own tools, as the harness has them;
 * - `niwa-only`: none of the harness's own tools, only those of the MCP servers niwa gives it;
 * - `{ allow }`: exactly the harness's own tools named, and those of the servers niwa gives it.
 *
 * A kind that cannot hold a session to the mode refuses it with `Unsupported` before the first
 * prompt; a tool left on silently would be a promise broken.
 */
export type ToolsMode = "all" | "niwa-only" | ToolAllowance;

export const ToolsModeSchema = z.union([
  z.literal("all"),
  z.literal("niwa-only"),
  z.object({ allow: z.array(z.string().min(1)).readonly() }).strict(),
]);

/** The mode said the way a refusal says it. */
export function describeToolsMode(mode: ToolsMode): string {
  return typeof mode === "string" ? `tools ${mode}` : `tools allow [${mode.allow.join(", ")}]`;
}

export const NO_VISIBLE_ACTIONS: VisibleActions = { actions: [], disabledTools: [] };

/**
 * One MCP server a session is given, as niwa says it.
 *
 * The spec is niwa's own: each harness kind maps it to the dialect that kind speaks, because the
 * dialects differ (Claude Code's ACP names the servers of a session, mcode the servers of a
 * handshake).
 */
export interface McpServerSpec {
  /** The name the session knows the server by. */
  readonly name: string;
  /** The program that starts the server. */
  readonly command: string;
  /** The arguments of the program, the first of which may carry the home. */
  readonly args: readonly string[];
  /** The environment the server is given. */
  readonly env: Readonly<Record<string, string>>;
  /**
   * The exact MCP tool names available to the session, when niwa knows them without connecting.
   * Its own server uses the tool names of the actions the session may see. A harness can use
   * the list to restrict this server or to include its tools in a session-wide allow-list.
   * Omit the list when the tools are unknown. An empty list names no tools.
   */
  readonly tools?: readonly string[];
  /**
   * What the server needs inside the session's box, as a box profile: the name of one (`"node"`),
   * or one given inline (`{ use: ["node"], read: [...] }`). The planner takes it like a profile,
   * with no rule of a grant, and no other profile may close its paths. It is for niwa's planner,
   * not for the harness: no dialect carries it.
   */
  readonly box?: BoxProfile | string;
}

/**
 * What happened to a message sent into a session: `delivered` into the running turn, `queued`
 * after the current turn, `started` a new turn, or `handled` by the harness itself with no turn
 * (a command it answers on its own). A busy session queues by default.
 */
export const DeliveryReceiptSchema = z.object({
  status: z.enum(["delivered", "queued", "started", "handled"]),
  turn: z.number().int().positive().optional(),
  at: z.number().int().nonnegative().optional(),
});
export type DeliveryReceipt = z.output<typeof DeliveryReceiptSchema>;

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

import { TurnFailureSchema } from "./failure.ts";
import type { TurnFailure } from "./failure.ts";

export { TurnFailureKindSchema, TurnFailureSchema } from "./failure.ts";
export type { TurnFailure, TurnFailureKind } from "./failure.ts";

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

/** Lifecycle phase of a subagent reported through `LifeEvent("subagent")`. */
export const SubagentPhaseSchema = z.enum(["started", "updated", "finished"]);
export type SubagentPhase = z.output<typeof SubagentPhaseSchema>;

/** One model offered by a harness installation, as discovered live or configured on the instance. */
export const HarnessModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  contextWindow: z.number().int().positive().optional(),
  reasoning: z.boolean().optional(),
  default: z.boolean().optional(),
});
export type HarnessModel = z.output<typeof HarnessModelSchema>;

/** Snapshot of a session's live delegation tree. */
export const DelegationSnapshotSchema = z.object({
  schemaVersion: z.number().int().optional(),
  rootSessionId: z.string().min(1),
  members: z.array(z.unknown()),
});
export type DelegationSnapshot = z.output<typeof DelegationSnapshotSchema>;

export const DelegationGetResultSchema = z.object({
  snapshot: DelegationSnapshotSchema,
});
export type DelegationGetResult = z.output<typeof DelegationGetResultSchema>;

export const DelegationStopOptionsSchema = z.object({
  targetSessionId: z.string().min(1).optional(),
});
export type DelegationStopOptions = z.output<typeof DelegationStopOptionsSchema>;

export const DelegationStopReceiptSchema = z.object({
  schemaVersion: z.number().int().optional(),
  rootSessionId: z.string().min(1),
  targetSessionId: z.string().min(1).optional(),
  stoppedSessionIds: z.array(z.string().min(1)),
  failedSessionIds: z.array(z.string().min(1)),
});
export type DelegationStopReceipt = z.output<typeof DelegationStopReceiptSchema>;

export const DelegationStopResultSchema = z.object({
  receipt: DelegationStopReceiptSchema,
});
export type DelegationStopResult = z.output<typeof DelegationStopResultSchema>;

export const DelegationMessageOptionsSchema = z.object({
  targetSessionId: z.string().min(1),
  text: z.string(),
  clientRequestId: z.string().min(1).optional(),
});
export type DelegationMessageOptions = z.output<typeof DelegationMessageOptionsSchema>;

export const DelegationMessageResultSchema = z.object({
  targetSessionId: z.string().min(1),
  turnId: z.string().min(1),
  mode: z.enum(["steered", "duplicate", "queued", "delivered"]).optional(),
});
export type DelegationMessageResult = z.output<typeof DelegationMessageResultSchema>;

export const DelegationTranscriptOptionsSchema = z.object({
  targetSessionId: z.string().min(1),
  limit: z.number().int().min(1).max(100).optional(),
  before: z.string().min(1).optional(),
});
export type DelegationTranscriptOptions = z.output<typeof DelegationTranscriptOptionsSchema>;

export const DelegationTranscriptResultSchema = z.object({
  targetSessionId: z.string().min(1),
  updates: z.array(z.unknown()),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).optional(),
});
export type DelegationTranscriptResult = z.output<typeof DelegationTranscriptResultSchema>;

/** Optional live subagent/delegation control surface for harnesses that expose it. */
export interface DelegationControl {
  /** Read the live delegation tree snapshot of a running session. */
  get(id: SessionId): Promise<DelegationGetResult>;
  /** Stop the delegation tree or one targeted delegated subtree. */
  stop(id: SessionId, options?: DelegationStopOptions): Promise<DelegationStopResult>;
  /** Send a live steer message to a running delegated subagent. */
  message(id: SessionId, options: DelegationMessageOptions): Promise<DelegationMessageResult>;
  /** Read paginated transcript updates of a delegated subagent. */
  transcript(id: SessionId, options: DelegationTranscriptOptions): Promise<DelegationTranscriptResult>;
}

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

/** Instruction channels a harness control side declares and whether it supports empty start. */
export const ContextChannelsSchema = z.object({
  turnContext: z.boolean(),
  emptyStart: z.boolean(),
  systemAppend: z.object({
    start: z.boolean(),
    coldResume: z.boolean(),
  }).optional(),
});
export type ContextChannels = z.output<typeof ContextChannelsSchema>;

/** A sign of life. */
export const LifeEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("turn-started"),
    turn: z.number().int().positive(),
    at: z.number().int().nonnegative().optional(),
  }),
  z.object({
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
  }),
  z.object({
    kind: z.literal("turn-discarded"),
    turn: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("activity"),
    at: z.number().int().nonnegative(),
    detail: z.string().optional(),
    /** The name of the tool the activity is a call of, when the harness says it; the sessions record keeps it only as a short identifier. */
    tool: z.string().optional(),
    /** The decision on a tool call the harness made by itself, when it says so. */
    permission: PermissionMarkSchema.optional(),
  }),
  /**
   * Claude Code's advisor (a stronger model it asks for a review) was called, or answered. The
   * answer is named by its kind, never by its text; the model is known only once it answered.
   */
  z.object({
    kind: z.literal("advisor"),
    at: z.number().int().nonnegative(),
    phase: z.enum(["started", "finished"]),
    callId: z.string().min(1),
    model: z.string().optional(),
    result: z.enum(["text", "redacted", "error"]).optional(),
    errorCode: z.string().optional(),
  }),
  /**
   * A message of the harness's protocol that niwa's snapshot of the protocol does not know (the
   * harness got newer): the protocol, the value of its discriminator, and the message as it came.
   */
  z.object({
    kind: z.literal("unknown-variant"),
    at: z.number().int().nonnegative(),
    /** The wire protocol the message came in. */
    protocol: ProtocolNameSchema,
    /** The value of the message's discriminator that this build of niwa does not know. */
    variant: VariantNameSchema,
    /** The message as it arrived. */
    raw: z.json(),
  }),
  z.object({
    /**
     * The harness named the model the session runs. A harness says it as soon as it knows, which
     * is after the start for the ones whose program names it with its first turn.
     */
    kind: z.literal("model"),
    model: ModelNameSchema,
  }),
  /**
   * The harness compacted the session's context. A harness that only reports the boundary leaves
   * `summary` out; one that exposes its summary or token counts supplies them here.
   */
  z.object({
    kind: z.literal("compacted"),
    at: z.number().int().nonnegative(),
    summary: z.string().optional(),
    trigger: CompactionTriggerSchema.optional(),
    tokensBefore: z.number().int().nonnegative().optional(),
    tokensAfter: z.number().int().nonnegative().optional(),
  }),
  /**
   * A subagent spawned, updated, or finished inside the session.
   */
  z.object({
    kind: z.literal("subagent"),
    at: z.number().int().nonnegative(),
    phase: SubagentPhaseSchema,
    childId: z.string().min(1),
    parentCallId: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
  }),
  /**
   * An MCP server inside the session changed connection state (started, connected, failed, needs auth, disabled).
   */
  z.object({
    kind: z.literal("mcp-status"),
    at: z.number().int().nonnegative(),
    server: z.string().min(1),
    status: McpServerStateSchema,
    error: z.string().optional(),
    reason: z.string().optional(),
    toolCount: z.number().int().nonnegative().optional(),
    source: z.string().optional(),
  }),
]);
export type LifeEvent = z.output<typeof LifeEventSchema>;

/**
 * A message as JSON, by its JSON text: what a harness put together from its parts may hold
 * `undefined` (no params), which JSON leaves out, and the message is not lost for it. A value that
 * has no JSON text (a cycle) reads as `null`.
 */
export function rawJson(value: unknown): Extract<LifeEvent, { kind: "unknown-variant" }>["raw"] {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : z.json().parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * The signs of life of a message that is not in niwa's snapshot of a protocol (the harness got
 * newer): the typed unknown, which the sessions plugin writes once for each variant, and an activity.
 * A session that keeps sending what niwa does not know is at work, and the unknown alone, written
 * once, would not say so. `detail` is what the activity says; it is the variant when not given.
 */
export function unknownVariantSigns(
  at: number,
  protocol: ProtocolName,
  variant: VariantName,
  raw: unknown,
  detail: string = variant,
): [LifeEvent, LifeEvent] {
  return [
    { kind: "unknown-variant", at, protocol, variant, raw: rawJson(raw) },
    { kind: "activity", at, detail },
  ];
}

/**
 * After a restart a last "turn started" proves nothing about now, so `unknown` is a first-class
 * answer, different from both `idle` and `running`.
 */
export type SessionState = "running" | "idle" | "unknown";

/**
 * What a question is asked with. The options blocks are the ones the session was started with: a
 * control side that asks in a process of its own gives it what the session's own process was given.
 */
export interface AskOptions<T> {
  /** The options block of the session's kind it was started with, by name; a control side reads its own. */
  readonly blocks?: OptionBlocks;
  /** The schema the answer must pass. */
  readonly schema: z.ZodType<T>;
  readonly prompt: Prompt;
  /**
   * The id of the question, when the harness cannot answer natively.
   *
   * Then niwa gives the session the action to submit an answer, bound to this question, and the
   * session calls it with this id. A harness that answers natively does not need it.
   */
  readonly question?: string;
  /**
   * A key the harness keeps with how the question's turn ended, where a side can.
   *
   * The process of a session may outlive the host that asked it. A host that starts again reads
   * the receipt under this key (`askReceipt`) to learn whether the turn ended and what it answered,
   * instead of taking text in the session's log for an answer.
   */
  readonly receipt?: string;
}

/**
 * How the turn of a question ended, as the session's own process recorded it when the agent
 * answered the prompt: the stop reason the agent gave, and the answer the turn ended with, read
 * from JSON as `ask` reads it (`undefined` when the text is not JSON).
 */
export interface AskReceipt {
  readonly stopReason: string;
  readonly value: unknown;
  readonly at: Timestamp;
}

export interface AskAnswer<T> {
  readonly session: SessionId;
  /** The value that passed the schema. */
  readonly value: T;
  readonly at: Timestamp;
}

/**
 * Where a message goes into a session. By default a message to a busy session is queued after
 * the current turn; `into: "turn"` asks for delivery into the running turn instead.
 */
export interface SendOptions {
  readonly into?: "turn";
  /** Optional multimodal attachments (images or files) delivered with this message. */
  readonly attachments?: readonly PromptAttachment[];
}

/**
 * How long a turn may run before the control side gives up on it, when the instance sets none
 * (`control.turnTimeoutMs`). A turn is the agent's work, not a call: it is bounded by hours, never
 * by the seconds a call to the harness may take.
 */
export const DEFAULT_TURN_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/**
 * What a session is started with. The options blocks (`claude`, `codex`, ...) are the options of the
 * kind the session is of, checked by niwa before the start: a control side reads its own block.
 */
export interface StartOptions {
  /** Host-authorized system sections, independent of the caller's prompt. */
  readonly systemAppend?: string;
  /** The options block of the session's kind (`{ claude: { advisor: false } }`), checked by niwa before the start. */
  readonly blocks?: OptionBlocks;
  /**
   * The first message of the session. When it has text, it becomes the session's first turn,
   * delivered the way a send delivers a message: the start does not wait for that turn to end.
   */
  readonly prompt: Prompt;
  readonly model?: string;
  readonly effort?: string;
  /** The working mode, for the whole life of the session; the instance's own, else `auto`, when absent. */
  readonly mode?: SessionMode;
  readonly visible?: VisibleActions;
  readonly cwd?: string;
  /** The MCP servers the session is given, as niwa names them. */
  readonly servers?: readonly McpServerSpec[];
  /**
   * The environment the session's own process runs in, on top of the one it inherits: niwa puts
   * the session's token in it (`NIWA_ID`), so `niwa` run from the agent's Bash is that session.
   * Every session has a process of its own, so every side applies it.
   */
  readonly env?: Readonly<Record<string, string>>;
  /** The tools the session may use; the harness's own when absent. */
  readonly tools?: ToolsMode;
  /** How much ambient user and workspace configuration the session reads; defaults to `"isolated"` where supported. */
  readonly context?: ContextMode;
  /** Run the session's process in a sandbox (L2): the process is started through the `spawnAgent` funnel. */
  readonly box?: BoxRequest;
  /**
   * How the harness's own sandbox and approvals sit inside that box, as its kind resolved them
   * (sessions refuse a launch that would nest a sandbox). A side applies `launch` to its process.
   */
  readonly posture?: Posture;
  /**
   * Where the session's reverse requests go: the permissions and the questions its agent asks of its
   * client. Without it a side answers them by its own policy, as a side used on its own does.
   */
  readonly reverse?: ReverseHandler;
  /**
   * Told the session's id as soon as the harness names it, before the first prompt is sent, by a
   * side whose harness names the session first. The caller writes it down, so a start cut off
   * while its prompt was going finds the session it made instead of making another.
   */
  readonly named?: (session: SessionId) => Promise<void> | void;
}

/**
 * What a session is resumed with. The options blocks are the ones the session was started with: a
 * process that is launched again is launched as the first one was.
 */
export interface ResumeOptions {
  /** Host-authorized append for a cold launch. A live process keeps its instructions. */
  readonly systemAppend?: string;
  /** The options block the session was started with, by name. */
  readonly blocks?: OptionBlocks;
  /** The mode the session was started in, for a process that is launched again: a session keeps its mode. */
  readonly mode?: SessionMode;
  /** The effort the session was started with, for a process that is launched again: a session keeps its effort. */
  readonly effort?: string;
  /**
   * The model the harness named for the session, for a process that is launched again: a session
   * keeps its model, not the alias it was asked for. Without it the instance's own stands.
   */
  readonly model?: ModelName;
  readonly prompt?: Prompt;
  readonly visible?: VisibleActions;
  /** The directory the session was started in, for a process that is launched again: a harness that loads a session by its directory needs the one it has. */
  readonly cwd?: string;
  /** The MCP servers the session is given, as niwa names them. */
  readonly servers?: readonly McpServerSpec[];
  /** The environment of the session's process, as in `StartOptions`. */
  readonly env?: Readonly<Record<string, string>>;
  /** The tools the session may use, as in `StartOptions`: the ones it was started with. */
  readonly tools?: ToolsMode;
  /** How much ambient user and workspace configuration a cold launch reads; defaults to what the session started with. */
  readonly context?: ContextMode;
  /** The box of the session's process, as in `StartOptions`. */
  readonly box?: BoxRequest;
  /** The posture of the session's process, as in `StartOptions`. */
  readonly posture?: Posture;
  /** Where the session's reverse requests go, as in `StartOptions`: a resume names the handler the session has from now on. */
  readonly reverse?: ReverseHandler;
}

/**
 * A session the harness has named, and what became of its first message.
 *
 * `first` is the receipt of the first turn, as a send would give it (`started` or `queued`);
 * a start without a prompt has none. The end of that turn is not part of the start: it is
 * observed like the end of any turn, through the signs of life and the state.
 */
export interface StartedSession {
  readonly session: SessionId;
  readonly first?: DeliveryReceipt;
  /** The working mode the session was given: the one asked for, or the instance's, or the default. */
  readonly mode?: SessionMode;
}

/** An operation the harness cannot do is refused by name, never emulated (capabilities.ts). */
export interface SessionControl {
  /** Instruction channels this adapter can install and the point at which it can name a session. */
  readonly contextChannels?: {
    readonly turnContext: boolean;
    readonly emptyStart: boolean;
    readonly systemAppend?: { readonly start: boolean; readonly coldResume: boolean };
  };

  /**
   * Starts a session. Until the harness names it there is no session, only a start in progress
   * whose result is that id.
   *
   * It returns as soon as the harness has named the session — never later than the moment the
   * first turn has begun, and never after waiting for that turn to end. A harness whose protocol
   * names the session only with the first prompt returns once the protocol has named it, which
   * is at the start of that turn. A start that fails before the session is named leaves no
   * session behind; a first turn that fails after the start returned is a turn that failed,
   * reported through the signs of life, and the session stays.
   */
  start(options: StartOptions): Promise<StartedSession>;

  resume(id: SessionId, options?: ResumeOptions): Promise<void>;

  /**
   * Attach the exact saved session in a fresh process with new launch authority.
   * Refuse live writers and unconfirmed idle state. Send no prompt and release
   * any new process on failure. Only sides that can prove these conditions implement it.
   */
  attachIdle?(id: SessionId, options: Omit<ResumeOptions, "prompt">): Promise<void>;

  /**
   * Sends into a session and says what happened to the message. A send that fails says how far the
   * message got (delivery.ts): `InputNotSent` when the harness never had it, `InputPossiblySent`
   * when it may have; any other failure is taken for possibly sent, and is never sent again.
   */
  send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt>;

  /** Interrupts a running turn. Only on explicit request, and only where the harness can. */
  interrupt(id: SessionId): Promise<void>;

  /**
   * Asks a session and returns a value that passed the schema.
   *
   * A busy session queues the question behind what is running and already queued, like a send:
   * the answer comes after those turns, never instead of them.
   */
  ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>>;

  /**
   * The receipt the session's process kept for a question asked with `receipt`, when it kept one.
   * Undefined says nothing about the turn: it may still run, or it ended without a receipt. Only a
   * side whose process records the end of a prompt implements it.
   */
  askReceipt?(id: SessionId, receipt: string): Promise<AskReceipt | undefined>;

  /**
   * Signs of life, as they happen.
   *
   * The stream is forward-only, with one exception: the turn signs a session gave before anyone
   * watched it (the first turn begins inside the start, before the caller holds the id) are kept,
   * a bounded few, and given to the first stream opened on the session. After that nothing is
   * kept.
   */
  life(id: SessionId): AsyncIterable<LifeEvent>;

  state(id: SessionId): Promise<SessionState>;

  /** Optional live subagent/delegation control, when the harness supports it. */
  readonly delegation?: DelegationControl;

  /**
   * Models currently offered by this harness installation, when the control side supports live
   * discovery.
   */
  listModels?(): Promise<readonly HarnessModel[]>;

  /**
   * Stops the process of one session and lets it go: what is running in it stops, and the session
   * is the harness's to resume later where it can. A side that holds a process or a query per
   * session implements it: ending a session releases nothing otherwise. A side that holds none
   * may leave it out.
   */
  close?(id: SessionId): Promise<void>;

  /**
   * Stops every session this side owns.
   *
   * A side that owns processes — the harness CLI and the MCP servers it was given — stops them
   * here, so nothing it started outlives the host that started it. A side that owns nothing may
   * leave it out.
   */
  dispose?(): Promise<void>;
}
