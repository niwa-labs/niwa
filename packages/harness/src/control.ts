/**
 * The control side: how niwa starts, steers and stops the sessions of a harness
 *. It owns the processes it starts and their termination.
 */

import { z } from "zod";

import { ArtifactRefSchema } from "@niwa-labs/core";
import type { Timestamp } from "@niwa-labs/core";

import { ToolsModeSchema, describeToolsMode } from "./capabilities.ts";
import type { SessionMode, ToolAllowance, ToolsMode } from "./capabilities.ts";
import type { Posture } from "./confinement.ts";
import type { BoxProfile, BoxRequest } from "@niwa-labs/sandbox";
import type { GoalControl, GoalPrompt } from "./goal.ts";
import type { OptionBlocks } from "./options.ts";
import type { ReverseHandler } from "./reverse.ts";
import {
  CompactionTriggerSchema,
  McpServerStateSchema,
  McpServerStatusSchema,
  ModelNameSchema,
  PermissionMarkSchema,
  ProtocolNameSchema,
  SessionEventSchema,
  SubagentPhaseSchema,
  TurnOutcomeSchema,
  TurnUsageSchema,
  VariantNameSchema,
  modelName,
  rawJson,
  unknownVariantSigns,
} from "./events.ts";
import type {
  CompactionTrigger,
  McpServerState,
  McpServerStatus,
  ModelName,
  PermissionMark,
  ProtocolName,
  SessionEvent,
  SessionId,
  SubagentPhase,
  TurnOutcome,
  TurnUsage,
  VariantName,
} from "./events.ts";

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

export { ToolsModeSchema, describeToolsMode };
export type { ToolAllowance, ToolsMode };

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

export {
  CompactionTriggerSchema,
  McpServerStateSchema,
  McpServerStatusSchema,
  ModelNameSchema,
  PermissionMarkSchema,
  ProtocolNameSchema,
  SubagentPhaseSchema,
  TurnOutcomeSchema,
  TurnUsageSchema,
  VariantNameSchema,
  modelName,
  rawJson,
  unknownVariantSigns,
};
export type {
  CompactionTrigger,
  McpServerState,
  McpServerStatus,
  ModelName,
  PermissionMark,
  ProtocolName,
  SubagentPhase,
  TurnOutcome,
  TurnUsage,
  VariantName,
};

export { TurnFailureKindSchema, TurnFailureSchema } from "./failure.ts";
export type { TurnFailure, TurnFailureKind } from "./failure.ts";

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

/** Unified live + offline session event schema; `LifeEvent` is an alias for `SessionEvent`. */
export const LifeEventSchema = SessionEventSchema;
export type LifeEvent = SessionEvent;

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
  /** Optional one-shot Session Goal carried on the prompt of this turn. */
  readonly goal?: GoalPrompt;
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
  /** Optional one-shot Session Goal carried on the first prompt of the session. */
  readonly goal?: GoalPrompt;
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
  /** Optional one-shot Session Goal carried on the prompt of this resume. */
  readonly goal?: GoalPrompt;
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

/** Options for an explicit context compaction request on a session. */
export interface CompactOptions {
  /** Optional guidance passed to the harness summarizer for what to preserve. */
  readonly customInstructions?: string;
}

/** Outcome of an explicit context compaction request. */
export interface CompactResult {
  readonly summary?: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
}

/**
 * Options for forking an existing session into a new independent warm child session.
 * The parent session remains live and unchanged.
 */
export interface ForkOptions {
  /** Host-authorized append for the child launch when the harness supports it. */
  readonly systemAppend?: string;
  /** Options block for the child launch, when overriding or preserving the parent's block. */
  readonly blocks?: OptionBlocks;
  /** Working mode for the child launch; defaults to the parent's mode. */
  readonly mode?: SessionMode;
  /** Reasoning effort for the child launch; defaults to the parent's effort. */
  readonly effort?: string;
  /** Model for the child launch; defaults to the parent's model. */
  readonly model?: ModelName;
  /** Working directory for the child launch; defaults to the parent's directory. */
  readonly cwd?: string;
  /** MCP servers given to the child session. */
  readonly servers?: readonly McpServerSpec[];
  /** Visible actions / disabled tools for the child session. */
  readonly visible?: VisibleActions;
  /** Environment for the child session's own process (including its own session token). */
  readonly env?: Readonly<Record<string, string>>;
  /** Tool mode for the child session. */
  readonly tools?: ToolsMode;
  /** Context mode for the child session. */
  readonly context?: ContextMode;
  /** Sandbox box request for the child session's own process. */
  readonly box?: BoxRequest;
  /** Sandbox posture for the child session's own process. */
  readonly posture?: Posture;
  /** Reverse request handler for the child session. */
  readonly reverse?: ReverseHandler;
  /**
   * Optional native boundary to fork from (e.g. a pi user-message entry id to fork before,
   * a zcode message id, or a codex turn id to fork through). Omit to fork at the current head.
   */
  readonly at?: string;
  /**
   * Called once the harness names the forked child session, so the caller can persist
   * its identity and bind authority before the child is finalized.
   */
  readonly named?: (session: SessionId) => Promise<void> | void;
}

/** Outcome of a native session fork: an independent warm child session. */
export interface ForkResult {
  readonly session: SessionId;
  /** The working mode the child session was given, when known. */
  readonly mode?: SessionMode;
  /** The native boundary actually forked from, when specified or reported. */
  readonly at?: string;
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
  attachIdle?(id: SessionId, options: Omit<ResumeOptions, "prompt" | "goal">): Promise<void>;

  /**
   * Sends into a session and says what happened to the message. A send that fails says how far the
   * message got (delivery.ts): `InputNotSent` when the harness never had it, `InputPossiblySent`
   * when it may have; any other failure is taken for possibly sent, and is never sent again.
   */
  send(id: SessionId, message: string, options?: SendOptions): Promise<DeliveryReceipt>;

  /** Interrupts a running turn. Only on explicit request, and only where the harness can. */
  interrupt(id: SessionId): Promise<void>;

  /**
   * Explicitly compacts the session's conversation context when the harness supports it.
   * Refuses if a turn is running or the harness does not support manual compaction.
   */
  compact?(id: SessionId, options?: CompactOptions): Promise<CompactResult>;

  /**
   * Forks an idle session into a new independent warm child session when the harness supports it.
   * Leaves the parent session live and unchanged.
   */
  fork?(id: SessionId, options?: ForkOptions): Promise<ForkResult>;

  /**
   * Asks a session and returns a value that passed the schema.
   *
   * A busy session queues the question behind what is running and already queued, like a send:
   * the answer comes after those turns, never instead of them.
   */
  ask<T>(id: SessionId, options: AskOptions<T>): Promise<AskAnswer<T>>;

  /**
   * Signs of life, as they happen.
   *
   * The stream is forward-only, with one exception: the turn signs a session gave before anyone
   * watched it (the first turn begins inside the start, before the caller holds the id) are kept,
   * a bounded few, and given to the first stream opened on the session. After that nothing is
   * kept.
   */
  life(id: SessionId): AsyncIterable<SessionEvent>;

  state(id: SessionId): Promise<SessionState>;

  /** Optional live subagent/delegation control, when the harness supports it. */
  readonly delegation?: DelegationControl;

  /** Optional live Session Goal control, when the harness supports it. */
  readonly goal?: GoalControl;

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
