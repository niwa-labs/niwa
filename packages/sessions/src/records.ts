/**
 * The records niwa writes about sessions.
 *
 * These are niwa's own records: what niwa knows about a session, said in niwa's own words. The
 * harness's own records are NOT copied here — the reading side reads those on demand.
 *
 * What is written is what only niwa can know: that a session was started, that a turn began and
 * ended, that there was activity, that the session ended, and whom it serves.
 */

import { z } from "zod";

import { actionName, record, stableJson, Address, ArtifactRefSchema, JsonSchemaValue } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import {
  CompactionTriggerSchema,
  ContextModeSchema,
  DeliveryReceiptSchema,
  InputOutcomeSchema,
  McpServerStateSchema,
  ModelNameSchema,
  OptionBlocksSchema,
  PermissionMarkSchema,
  ProtocolNameSchema,
  SessionModeSchema,
  SubagentPhaseSchema,
  ToolsModeSchema,
  TurnFailureSchema,
  TurnUsageSchema,
  VariantNameSchema,
} from "@niwa-labs/harness";
import { BoxAccessSchema, BoxManifestSchema, DenialHintSchema, MAX_HINTS, SessionBoxSchema } from "@niwa-labs/sandbox";

import { RetryEffectSchema, SessionRetryCancelled, SessionRetryScheduled, SessionRetryStopped } from "./retry.ts";
import { NiwaSessionIdSchema, SessionRefSchema } from "./identity.ts";
import {
  ObservationConfidenceSchema,
  OperationMilestoneSchema,
  OperationStateSchema,
  OriginKindSchema,
  PoolGateSchema,
  ProviderObservationKindSchema,
  RetryClassSchema,
  RetryStateSchema,
  SessionMessageStatusSchema,
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  GoalSchema,
} from "./contracts.ts";
import type { DeliveryReceipt } from "@niwa-labs/harness";

// What became of a message sent into a session: the harness defines it, and the modules that
// speak to sessions read it from here.
export { DeliveryReceiptSchema };
export type { DeliveryReceipt };

/** The name of the action that sends a message into a session. */
export const SESSION_SEND: ActionName = actionName("session.send");

/** What a module asks of the sessions module to send a message into a session. */
export interface SessionSendInput {
  /** The session, as the sessions module names it. */
  session: string;
  /** The text of the message. */
  message: string;
}

/** What the sessions module answers. */
export interface SessionSendOutput {
  /** What became of the message. */
  receipt: DeliveryReceipt;
}

/**
 * What a failure of a boxed session adds to its record: the denials its own words point at (heuristic,
 * bounded) and the mark of the box manifest of that launch, which holds the box and the command.
 */
const BoxDiagnosis = {
  hints: z.array(DenialHintSchema).max(MAX_HINTS).optional(),
  manifest: z.string().min(1).optional(),
};

const LaunchContext = {
  profile: z.string().optional(),
  requestedModel: z.string().optional(),
  retry: RetryEffectSchema.optional(),
  run: z.string().min(1).optional(),
  parentSession: SessionRefSchema.optional(),
  /** Effective access items, including defaults; the starting point for nested boxes. */
  boxAccess: BoxAccessSchema.optional(),
  disabledTools: z.array(z.string()).optional(),
  /** Verified origin category of the caller that started the session. */
  originKind: OriginKindSchema.optional(),
  /** Whether the session is internal background work (hidden from user statusline rows). */
  background: z.boolean().optional(),
};

/**
 * A session was started.
 *
 * The session is named here: niwa writes the record only once the harness has given the session
 * its id. A start that has not produced an id yet has no record.
 */
export const SessionStarted = record(
  "session.started",
  z.object({
    /** The session that was started: the harness and the id it gave. */
    session: SessionRefSchema,
    ...LaunchContext,
    /** A new independent lifetime of the same native session. The original start remains its lineage. */
    recovered: z.object({ operation: z.string(), evidence: z.string(), run: z.string() }).optional(),
    /** The id niwa gave it, issued from the starting call. */
    id: NiwaSessionIdSchema,
    /** The working directory it was started in, when it was given one. */
    cwd: z.string().optional(),
    /** The effort it was asked to start with, when one was chosen. */
    effort: z.string().optional(),
    /** The working mode the session was given: the one asked for, or the instance's, or the default. */
    mode: SessionModeSchema.optional(),
    /** Ambient workspace/user context isolation mode persisted for cold resume (`"isolated" | "project" | "owner"`). */
    context: ContextModeSchema.optional(),
    /** The options block of its kind the session was started with, so a resume starts it again with them; absent when it had none. */
    options: OptionBlocksSchema.optional(),
    /** The tools the session was started with, so a resume launches it with the same; absent for the harness's own. */
    tools: ToolsModeSchema.optional(),
    /** What the start asked of its box, so a resume launches it in the same; absent when it asked nothing. */
    box: SessionBoxSchema.optional(),
    /** How long, in milliseconds, a turn may go with no progress before the session counts as stuck; absent when none was set. */
    stuckAfter: z.number().int().positive().optional(),
  }),
  { providerOnly: "sessions" },
);

/**
 * The harness named the model the session runs.
 *
 * A session has one model: the one the harness says, not the alias it was asked for. The start
 * cannot know it, as most harnesses name it only after the start, so it is a record of its own,
 * written when the harness names it. Until then the model of the session is unknown. A resume
 * starts the session with the latest one.
 */
export const SessionModel = record(
  "session.model",
  z.object({
    /** The session that runs the model. */
    session: SessionRefSchema,
    /** The model, as the harness named it. */
    model: ModelNameSchema,
  }),
);

/** A turn began: the session is working. */
export const SessionTurnStarted = record(
  "session.turn-started",
  z.object({
    /** The session the turn belongs to. */
    session: SessionRefSchema,
    /** The number of the turn. */
    turn: z.number().int().positive(),
  }),
);

/**
 * How a turn ended: `interrupted` when niwa interrupted it on request; otherwise what the harness
 * said of it, `completed`, `failed` or `unknown` (nobody knows what became of it).
 */
export const TurnEnding = z.enum(["completed", "interrupted", "failed", "unknown"]);
export type TurnEnding = z.infer<typeof TurnEnding>;

/** A turn ended: the session is not working on that turn any more. */
export const SessionTurnEnded = record(
  "session.turn-ended",
  z.object({
    /** The session the turn belongs to. */
    session: SessionRefSchema,
    /** The number of the turn. */
    turn: z.number().int().positive(),
    /**
     * How it ended: `interrupted` when niwa interrupted it on request, otherwise what the harness
     * said of the turn, and `completed` when it said nothing. A record written before niwa said
     * how has none: it reads as completed.
     */
    how: TurnEnding.optional(),
    diagnostic: z.string().optional(),
    /** The diagnostic kept as an artifact when it was too large for a record; it wins over `diagnostic`. */
    diagnosticArtifact: ArtifactRefSchema.optional(),
    failure: TurnFailureSchema.optional(),
    usage: TurnUsageSchema.optional(),
    /** What the harness's process wrote to its stderr before a failed turn, kept whole as an artifact. */
    stderr: ArtifactRefSchema.optional(),
    ...BoxDiagnosis,
  }),
);

/** The name of a tool: a short identifier, which cannot carry free text. */
export const ActivityToolSchema = z.string().regex(/^[A-Za-z0-9_.:\-]{1,64}$/);

/**
 * Something happened in the session: a sign of life. Only that it happened, never what, except for
 * the name of the tool it is a call of (a bounded identifier, never free text) and a decision the
 * harness made on a tool call by itself (without its free-text reason), and the signature of the
 * arguments of the latest call: the latest of each in a throttle window is kept as it was said.
 */
export const SessionActivity = record(
  "session.activity",
  z.object({
    /** The session the activity belongs to. */
    session: SessionRefSchema,
    /** The decision the harness made on a tool call without asking, when the activity is one. */
    permission: PermissionMarkSchema.optional(),
    /** The tool the latest call of the window was of. */
    tool: ActivityToolSchema.optional(),
    /**
     * The SHA-256 prefix of the arguments of the latest tool call of the window, taken over their
     * stable JSON so reordered keys match: it tells two calls apart without keeping the arguments,
     * their paths or their secrets.
     */
    sig: z.string().regex(/^[0-9a-f]{12,16}$/).optional(),
  }),
);

/**
 * Claude Code's advisor (a stronger model it asks for a review) was called, or answered: the kind
 * of the answer, never its text.
 */
export const SessionAdvisor = record(
  "session.advisor",
  z.object({
    session: SessionRefSchema,
    phase: z.enum(["started", "finished"]),
    /** The harness's id of the advisor's call, so the answer is paired with it. */
    callId: z.string().min(1),
    model: z.string().optional(),
    result: z.enum(["text", "redacted", "error"]).optional(),
    errorCode: z.string().optional(),
  }),
);

/**
 * A subagent spawned, updated, or finished inside a session.
 */
export const SessionSubagent = record(
  "session.subagent",
  z.object({
    session: SessionRefSchema,
    phase: SubagentPhaseSchema,
    childId: z.string().min(1),
    parentCallId: z.string().min(1).optional(),
    role: z.string().min(1).optional(),
    status: z.string().min(1).optional(),
  }),
);

/**
 * An MCP server inside a session changed connection state (pending, connected, failed, needs-auth, disabled).
 * When a server fails inside a sandboxed session, box denial hints are attached when matched.
 */
export const SessionMcpStatus = record(
  "session.mcp-status",
  z.object({
    session: SessionRefSchema,
    server: z.string().min(1),
    status: McpServerStateSchema,
    error: z.string().optional(),
    reason: z.string().optional(),
    toolCount: z.number().int().nonnegative().optional(),
    source: z.string().optional(),
    ...BoxDiagnosis,
  }),
);

/**
 * The harness said something niwa does not know: a variant of its wire protocol that this build
 * of niwa was not made for, because the harness got newer. The session goes on; the message is
 * kept as it arrived, so that it can be read and the build taught.
 */
export const SessionUnknownVariant = record(
  "session.unknown-variant",
  z.object({
    /** The session the message came in. */
    session: SessionRefSchema,
    /** The wire protocol. */
    protocol: ProtocolNameSchema,
    /** The value of the message's discriminator that is not known. */
    variant: VariantNameSchema,
    /** The message as it arrived, or its beginning when it is long. */
    raw: z.json(),
  }),
);

/**
 * The harness compacted the session by itself.
 *
 * The summary is the harness's own and niwa does not rewrite it. It is kept because it is the
 * seed of the next session, and the best seed there is: the harness wrote it, knowing what it
 * was dropping.
 */
export const SessionCompacted = record(
  "session.compacted",
  z.object({
    /** The session that was compacted. */
    session: SessionRefSchema,
    /** The harness's own summary, when available at compaction time. */
    summary: z.string().optional(),
    /** What triggered the compaction, when the harness reports it. */
    trigger: CompactionTriggerSchema.optional(),
    /** Approximate token count before compaction, when the harness reports it. */
    tokensBefore: z.number().int().nonnegative().optional(),
    /** Approximate token count after compaction, when the harness reports it. */
    tokensAfter: z.number().int().nonnegative().optional(),
  }),
);

/**
 * A session was forked into a new independent child session.
 * The parent session remains live and unchanged.
 */
export const SessionForked = record(
  "session.forked",
  z.object({
    /** The parent session that was forked. */
    parent: SessionRefSchema,
    /** The new independent child session. */
    session: SessionRefSchema,
    /** The niwa id issued for the child session. */
    id: NiwaSessionIdSchema,
    /** The native boundary forked from, when specified or reported. */
    at: z.string().optional(),
  }),
);

/** The session ended: it will not work again. */
export const SessionEnded = record(
  "session.ended",
  z.object({
    /** The session that ended. */
    session: SessionRefSchema,
    /** Why it ended, when there is a reason to give. */
    reason: z.string().optional(),
  }),
);

/**
 * A session goal snapshot, as the harness reported it or as an operator set it.
 *
 * The snapshots are folded into the session's goal projection by `updatedAt`: a snapshot older than
 * the projection is kept in the journal but never replaces it, and a cleared goal (`goal: null`)
 * keeps its `updatedAt` so a stale snapshot arriving later cannot revive it.
 */
export const SessionGoal = record(
  "session.goal",
  z.object({
    /** The session the goal belongs to. */
    session: SessionRefSchema,
    /** The goal snapshot, or null when the goal was cleared. */
    goal: GoalSchema.nullable(),
    /** The id of the goal the snapshot belongs to, when known (the cleared goal's id for a clear). */
    goalId: z.string().min(1).optional(),
    /** The snapshot's monotonic epoch: the goal's `updatedAt`, or the time of a clear. */
    updatedAt: z.number().int().nonnegative(),
  }),
);

/**
 * The live process attachment of a session detached (control stream closed, process exited, or
 * host shut down). The conversation itself remains alive on disk and can be reattached later.
 */
export const SessionDetached = record(
  "session.detached",
  z.object({
    /** The session whose process attachment ended. */
    session: SessionRefSchema,
    /** The mark of the detached attachment, when known. */
    mark: z.string().optional(),
    /** Why the process detached. */
    reason: z.string(),
  }),
);

/** Ownership of a workflow session transferred from one run to another. */
export const SessionTransferred = record(
  "session.transferred",
  z.object({
    /** The session whose ownership transferred. */
    session: SessionRefSchema,
    /** The run that previously owned the session. */
    fromRun: z.string(),
    /** The run that now owns the session. */
    toRun: z.string(),
  }),
);

/**
 * How a tracked turn settled, with the exact semantics of `session.turn-wait`: its answer (parsed against the schema the
 * tracked send was given, when it had one), or the reason there is none. A group wait reports this per handle; a
 * handle it names as pending has not settled.
 */
export const TurnSettledResult = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("completed"),
    value: z.json().optional(),
    /** The completed value kept as an artifact when it was too large for a record; it wins over `value`. */
    valueArtifact: ArtifactRefSchema.optional(),
    usage: TurnUsageSchema.optional(),
  }),
  z.object({ status: z.literal("handled") }),
  z.object({
    status: z.literal("ended"),
    how: TurnEnding.exclude(["completed"]),
    diagnostic: z.string().optional(),
    /** The diagnostic kept as an artifact when it was too large for a record; it wins over `diagnostic`. */
    diagnosticArtifact: ArtifactRefSchema.optional(),
    failure: TurnFailureSchema.optional(),
    usage: TurnUsageSchema.optional(),
  }),
  z.object({ status: z.literal("no-answer") }),
  z.object({ status: z.literal("invalid-answer") }),
]);

/** Terminal settlement record for a tracked turn, keyed by its operation id for parkable waits. */
export const SessionTurnSettled = record(
  "session.turn.settled",
  z.object({
    /** The session the tracked turn belongs to. */
    session: SessionRefSchema,
    /** The operation id of the tracked turn. */
    operation: z.string(),
    /** The final settled outcome of the turn. */
    result: TurnSettledResult,
  }),
);

/**
 * Where an attachment came from.
 *
 * - `explicit` — a person or a plugin chose it;
 * - `insert` — the insert inside the harness reported it;
 * - `directory` — it was read from the working directory the session runs in;
 * - `judgement` — it was inferred.
 */
export const BelongingSource = z.enum(["explicit", "insert", "directory", "judgement"]);
export type BelongingSource = z.infer<typeof BelongingSource>;

/**
 * Whom a session serves.
 *
 * A session has no relation fields of its own: where it came from is its cause. Whom it serves —
 * an agent, a task — is a separate record of belonging, written with its source.
 */
export const SessionBelongs = record(
  "session.belongs",
  z.object({
    /** The session that serves this address. */
    session: SessionRefSchema,
    /**
     * Whom the session serves.
     *
     * An address is a tagged value, never a bare string: the kind says what it is, so a reader
     * does not have to guess.
     */
    to: Address,
    /** Where the attachment came from. */
    source: BelongingSource,
  }),
);

/**
 * Do two addresses name the same thing?
 *
 * The comparison is on the value: two addresses that say the same are the same address, however
 * their keys were written.
 */
export function sameAddress(one: Address, other: Address): boolean {
  return stableJson(one) === stableJson(other);
}

/**
 * The niwa MCP server a session was given carries this mark, and the mark names the session.
 *
 * The server is started by the harness, not by niwa, so it cannot know which session it serves;
 * it is given a random mark in its environment (`NIWA_SESSION_MARK`) and asks niwa by the mark.
 * The pairing is written once the harness has named the session: start and resume each write
 * their own mark.
 */
export const SessionMarked = record(
  "session.marked",
  z.object({
    /** The session the server serves. */
    session: SessionRefSchema,
    /** The mark the server was given. */
    mark: z.string().min(1),
  }),
  { providerOnly: "sessions" },
);

/**
 * The box a session's process is about to be started in, kept before the process exists: the
 * request with where each item came from, the paths it resolved to and where each came from, what
 * was closed and left out, the rules of the caller's grant it took, and the policy the sandbox
 * reports it applies. The mark is the one the session was started with, and `session.marked`
 * pairs it with the session once the harness has named it. The environment of the process is kept
 * by its names only: its values hold the session's token and the keys a harness is given for its
 * provider, and the journal keeps neither.
 */
export const SessionBoxManifest = record(
  "session.box.manifest",
  BoxManifestSchema.extend({
    /** The mark of the session whose process this is. */
    mark: z.string().min(1),
    /** The harness instance that starts the process. */
    harness: z.string().min(1),
    /** The command the box runs, bounded and without the credentials of its environment: enough to run it again by hand. */
    argv: z.array(z.string()).optional(),
    /** How the harness's own sandbox and approvals sit in this box, and who holds each guarantee. */
    posture: z.object({
      inner: z.enum(["off", "on", "none"]),
      approval: z.enum(["ask", "edits-auto", "never"]),
      enforcedBy: z.object({
        reach: z.enum(["box", "harness", "nobody"]),
        approval: z.enum(["niwa", "harness", "nobody"]),
      }),
    }).optional(),
  }),
);

/**
 * An input given an operation id by its caller is about to be sent into a session: written before
 * the send, so a host that stops in the middle of it knows the input may have gone.
 */
export const SessionInputSending = record(
  "session.input.sending",
  z.object({
    session: SessionRefSchema,
    /** The id the caller gave the operation: a retry with it is answered from these records. */
    operation: z.string().min(1),
    /** The SHA-256 of the input, so a retry with another body under the same id is told apart. */
    digest: z.string().min(1),
  }),
);

/** What became of an input that was given an operation id: accepted, never sent, or possibly sent. */
export const SessionInputSettled = record(
  "session.input.settled",
  z.object({
    session: SessionRefSchema,
    operation: z.string().min(1),
    outcome: InputOutcomeSchema,
    track: z.object({
      schema: JsonSchemaValue.optional(),
      retry: RetryEffectSchema.optional(),
      lineage: z.object({ logicalTurn: z.number().int().positive(), attempt: z.number().int().min(2).max(10) }).optional(),
    }).optional(),
  }),
);

/** The outcome kept for an explicitly tracked turn, with its final answer or safe failure diagnostic. */
export const SessionTurnResult = record(
  "session.turn-result",
  z.object({
    session: SessionRefSchema,
    turn: z.number().int().positive(),
    how: TurnEnding,
    answer: z.string().optional(),
    /** The answer kept as an artifact when it was too large for a record; it wins over `answer`. */
    answerArtifact: ArtifactRefSchema.optional(),
    diagnostic: z.string().optional(),
    /** The diagnostic kept as an artifact when it was too large for a record; it wins over `diagnostic`. */
    diagnosticArtifact: ArtifactRefSchema.optional(),
    failure: TurnFailureSchema.optional(),
    usage: TurnUsageSchema.optional(),
  }),
);

/**
 * A start given an operation id is about to ask its harness for a session: written before anything is
 * sent, so a retry while it runs, or after a host stopped in the middle of it, never starts a second one.
 */
export const SessionStartReserved = record(
  "session.start.reserved",
  z.object({
    ...LaunchContext,
    mark: z.string().optional(),
    tools: ToolsModeSchema.optional(),
    context: ContextModeSchema.optional(),
    mcpTurnFence: z.literal(true).optional(),
    operation: z.string().min(1),
    /** The SHA-256 of the starting identity and input, so another caller or request cannot replay it. */
    digest: z.string().min(1),
    /** The directory the session is started in, when it was given one. */
    cwd: z.string().optional(),
  }),
  { providerOnly: "sessions" },
);

/** A managed conversation requires a host-issued turn for its MCP tools, including on cold resume. */
export const SessionMcpTurnProtected = record(
  "session.mcp-turn.protected",
  z.object({ sessionId: NiwaSessionIdSchema }),
  { providerOnly: "sessions" },
);

/** The harness named the session of a start under an operation, before its first prompt went. */
export const SessionStartNamed = record(
  "session.start.named",
  z.object({
    operation: z.string().min(1),
    session: SessionRefSchema,
  }),
);

/** A start under an operation failed before anything reached its harness: a retry starts again. */
export const SessionStartUnsent = record(
  "session.start.unsent",
  z.object({
    operation: z.string().min(1),
    reason: z.string(),
    /** What the harness's process wrote to its stderr before the failure, kept whole as an artifact. */
    stderr: ArtifactRefSchema.optional(),
    ...BoxDiagnosis,
  }),
);

/**
 * A start under an operation failed after its harness may have taken the input: the reservation
 * stays, so a retry never starts a second session, and the reason is kept here.
 */
export const SessionStartFailed = record(
  "session.start.failed",
  z.object({
    operation: z.string().min(1),
    reason: z.string(),
    /** What the harness's process wrote to its stderr before the failure, kept whole as an artifact. */
    stderr: ArtifactRefSchema.optional(),
    ...BoxDiagnosis,
  }),
);

/** Durable intent for a native `session.ask` call so `check(operation)` works outside host invocations too. */
export const SessionAskStarted = record(
  "session.ask.started",
  z.object({
    session: SessionRefSchema,
    operation: z.string().min(1),
    schema: JsonSchemaValue,
  }),
  { providerOnly: "sessions" },
);

/** Metadata-only delivery transition for `session.message.send` (never carries message text). */
export const SessionMessageChanged = record(
  "session.message.changed",
  z.strictObject({
    requestId: z.string().min(1).max(256),
    status: SessionMessageStatusSchema,
  }),
  { providerOnly: "sessions" },
);

const HostEventEnvelope = {
  v: z.literal(1),
  id: z.string().min(1),
  at: z.number().int().nonnegative(),
  rev: z.number().int().positive(),
};

/** Durable operation enqueued into the host FIFO admission queue. */
export const SessionOperationQueued = record(
  "session.operation.queued",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    session: SessionRefSchema.optional(),
    action: z.string().min(1),
    routeLabel: z.string().min(1),
    ticket: z.number().int().positive(),
  }),
  { providerOnly: "sessions" },
);

/** Durable operation reached a milestone (or terminal outcome) ready for caller/workflow wake. */
export const SessionOperationReady = record(
  "session.operation.ready",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    milestone: OperationMilestoneSchema,
    resultRef: z.string().min(1),
    digest: z.string().min(1),
    outcome: z.enum(["ok", "error", "cancelled", "uncertain"]).optional(),
  }),
  { providerOnly: "sessions" },
);

/** Generic admission transition for an operation (safe for owning caller without pool projection grant). */
export const SessionAdmissionChanged = record(
  "session.admission.changed",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    state: OperationStateSchema,
    scopeIds: z.array(z.string().min(1)),
    reason: z.string().min(1).optional(),
    eligibleAt: z.number().int().nonnegative().optional(),
    fence: z.number().int().nonnegative(),
  }),
  { providerOnly: "sessions" },
);

/** Subscription pool, lane, or smoothing scope gate/capacity transition. */
export const SessionPoolChanged = record(
  "session.pool.changed",
  z.object({
    ...HostEventEnvelope,
    pool: z.string().min(1),
    scope: z.string().min(1),
    gate: PoolGateSchema,
    untilMs: z.number().int().nonnegative().optional(),
    source: z.string().min(1).optional(),
    generation: z.number().int().nonnegative(),
    active: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    cap: z.number().int().positive().optional(),
    asOf: z.number().int().nonnegative(),
  }),
  { providerOnly: "sessions" },
);

/** Sanitized provider quota/rate-limit/overload observation for a scope (never raw bodies or credentials). */
export const SessionProviderObserved = record(
  "session.provider.observed",
  z.object({
    ...HostEventEnvelope,
    pool: z.string().min(1),
    scope: z.string().min(1),
    attemptRef: z.string().min(1),
    kind: ProviderObservationKindSchema,
    observedAt: z.number().int().nonnegative(),
    resetAtMs: z.number().int().nonnegative().optional(),
    remaining: z.number().nonnegative().nullable().optional(),
    unit: z.string().min(1).optional(),
    confidence: ObservationConfidenceSchema,
  }),
  { providerOnly: "sessions" },
);

/** Durable cancellation of an operation. */
export const SessionOperationCancelled = record(
  "session.operation.cancelled",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    reason: z.string().min(1),
    session: SessionRefSchema.optional(),
  }),
  { providerOnly: "sessions" },
);

/** Delivery outcome became ambiguous and requires reconciliation or audited owner resolution. */
export const SessionOperationUncertain = record(
  "session.operation.uncertain",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    reason: z.string().min(1),
    session: SessionRefSchema.optional(),
  }),
  { providerOnly: "sessions" },
);

/** Bounded sanitized tool-call and response-round telemetry delta (zero raw arguments or outputs). */
export const SessionToolDelta = record(
  "session.tool.delta",
  z.object({
    ...HostEventEnvelope,
    session: SessionRefSchema,
    op: z.string().min(1),
    attempt: z.number().int().positive(),
    turn: z.number().int().positive().optional(),
    coverage: ToolDeltaCoverageSchema,
    rounds: z.array(ToolDeltaRoundSchema).max(64),
    entries: z.array(ToolDeltaEntrySchema).max(64),
  }),
  { providerOnly: "sessions" },
);

/** Internal host scheduler due trigger for driving a reserved or retry-due operation. */
export const SessionDispatchDue = record(
  "session.dispatch.due",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    generation: z.number().int().nonnegative(),
    due: z.number().int().nonnegative(),
  }),
  { providerOnly: "sessions" },
);

/** Host retry lifecycle transition emitted on scheduled, eligible, admitted, exhausted, cancelled, and reconciled. */
export const SessionRetryChanged = record(
  "session.retry.changed",
  z.object({
    ...HostEventEnvelope,
    op: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    class: RetryClassSchema,
    state: RetryStateSchema,
    ordinal: z.number().int().nonnegative(),
    nextDue: z.number().int().nonnegative().optional(),
    scope: z.string().min(1).optional(),
    generation: z.number().int().nonnegative().optional(),
    originKind: OriginKindSchema,
  }),
  { providerOnly: "sessions" },
);

/** Restricted audit record emitted for privileged pool probe, release, and operation resolution actions. */
export const SessionPoolControlled = record(
  "session.pool.controlled",
  z.object({
    ...HostEventEnvelope,
    scope: z.string().min(1),
    generation: z.number().int().nonnegative(),
    verb: z.enum(["probe", "release", "resolve"]),
    actorRef: z.string().min(1),
    evidenceRef: z.string().min(1).optional(),
    outcome: z.string().min(1),
  }),
  { providerOnly: "sessions" },
);

/** The record types this module declares, in the order they are declared. */
export const SESSION_TYPES = [
  SessionStarted,
  SessionModel,
  SessionTurnStarted,
  SessionTurnEnded,
  SessionActivity,
  SessionAdvisor,
  SessionSubagent,
  SessionMcpStatus,
  SessionUnknownVariant,
  SessionCompacted,
  SessionForked,
  SessionGoal,
  SessionDetached,
  SessionEnded,
  SessionTransferred,
  SessionBelongs,
  SessionMarked,
  SessionBoxManifest,
  SessionInputSending,
  SessionInputSettled,
  SessionAskStarted,
  SessionMessageChanged,
  SessionTurnResult,
  SessionTurnSettled,
  SessionRetryScheduled,
  SessionRetryCancelled,
  SessionRetryStopped,
  SessionStartReserved,
  SessionMcpTurnProtected,
  SessionStartNamed,
  SessionStartUnsent,
  SessionStartFailed,
  SessionOperationQueued,
  SessionOperationReady,
  SessionAdmissionChanged,
  SessionPoolChanged,
  SessionProviderObserved,
  SessionOperationCancelled,
  SessionOperationUncertain,
  SessionToolDelta,
  SessionDispatchDue,
  SessionRetryChanged,
  SessionPoolControlled,
] as const;
