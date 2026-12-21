/**
 * The actions of the sessions module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call a session action with input and output checked by the type
 * checker, on the host and on a client. The module's factory builds its real actions from the same
 * references (`action(sessionStart, { recovery, run })`), so the schemas are one value.
 */

import { z } from "zod";
import { TurnEffectsSchema } from "./retry.ts";
import { SessionRefSchema } from "./identity.ts";

import { JsonSchemaValue, actionRef } from "@niwa-labs/core";
import {
  ContextChannelsSchema,
  ContextModeSchema,
  DelegationGetResultSchema,
  DelegationMessageResultSchema,
  DelegationStopReceiptSchema,
  DelegationTranscriptResultSchema,
  DeliveryReceiptSchema,
  HarnessIdSchema,
  HarnessKindSchema,
  HarnessModelSchema,
  HarnessSidesSchema,
  MachineIdSchema,
  OptionsBlockNameSchema,
  OptionBlocksSchema,
  PromptAttachmentSchema,
  SessionModeSchema,
  ToolsModeSchema,
  withBlocks,
} from "@niwa-labs/harness";
import { SessionBoxDefaultSchema, SessionBoxSchema } from "@niwa-labs/sandbox";

import {
  BelongingSchema,
  NiwaSessionIdSchema,
  OpenQuestionSchema,
  OperationInspectResultSchema,
  OperationMilestoneSchema,
  OperationResolveDecisionSchema,
  OperationRowSchema,
  OperationStateSchema,
  OriginKindSchema,
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
  POOL_REFRESH_RECORD_TYPES,
  PoolGateSchema,
  PoolLaneItemSchema,
  PoolListItemSchema,
  PoolObservationSchema,
  PoolOperationsTabSchema,
  PoolProbeOutcomeSchema,
  PoolProtectionItemSchema,
  PoolSummarySchema,
  RetryClassSchema,
  RetryStateSchema,
  SESSION_LIST_DEFAULT,
  SESSION_LIST_MAX,
  GoalCommandCheckSchema,
  GoalCreateSchema,
  GoalExecutionWaitReasonSchema,
  GoalExecutionWaitSchema,
  GoalLastVerificationSchema,
  GoalPatchSchema,
  GoalRequestSchema,
  GoalSchema,
  GoalStatusReasonSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  SessionEntrySchema,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  SessionRefInput,
  SessionTurnHandle,
  TURN_WAIT_MANY_MAX,
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  TurnFailureDeliverySchema,
  TurnFailureLimitSchema,
  TurnSettledResult,
  TurnWaitRequestSchema,
  TurnTimeout,
  TurnWaitResult,
  UnreadableSchema,
  sessionBelong,
  sessionCompact,
  sessionEnd,
  sessionGet,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  sessionOpenQuestions,
  sessionOperationCancel,
  sessionOperationGet,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationResolve,
  sessionOperationStop,
  sessionPoolList,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionRead,
  sessionRunning,
  sessionSearch,
  sessionTurnWait,
  sessionTurnWaitMany,
} from "./contracts.ts";
import { PromptInputSchema } from "./prompt.ts";
import { VisibleActionsInputSchema } from "./visible.ts";

export type { TurnWaitRequest } from "./contracts.ts";

export {
  BelongingSchema,
  OpenQuestionSchema,
  OperationInspectResultSchema,
  OperationMilestoneSchema,
  OperationResolveDecisionSchema,
  OperationRowSchema,
  OperationStateSchema,
  OriginKindSchema,
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
  POOL_REFRESH_RECORD_TYPES,
  PoolGateSchema,
  PoolLaneItemSchema,
  PoolListItemSchema,
  PoolObservationSchema,
  PoolOperationsTabSchema,
  PoolProbeOutcomeSchema,
  PoolProtectionItemSchema,
  PoolSummarySchema,
  RetryClassSchema,
  RetryStateSchema,
  SESSION_LIST_DEFAULT,
  SESSION_LIST_MAX,
  GoalCommandCheckSchema,
  GoalCreateSchema,
  GoalExecutionWaitReasonSchema,
  GoalExecutionWaitSchema,
  GoalLastVerificationSchema,
  GoalPatchSchema,
  GoalRequestSchema,
  GoalSchema,
  GoalStatusReasonSchema,
  GoalStatusSchema,
  GoalVerificationModeSchema,
  SessionEntrySchema,
  SessionMessageSchema,
  SessionMessageSendInputSchema,
  SessionMessageStatusInputSchema,
  SessionMessageStatusSchema,
  SessionMessageTargetInputSchema,
  SessionMessageTargetOutputSchema,
  SessionRefInput,
  SessionTurnHandle,
  TURN_WAIT_MANY_MAX,
  ToolDeltaCoverageSchema,
  ToolDeltaEntrySchema,
  ToolDeltaRoundSchema,
  TurnFailureDeliverySchema,
  TurnFailureLimitSchema,
  TurnSettledResult,
  TurnWaitRequestSchema,
  UnreadableSchema,
  sessionBelong,
  sessionCompact,
  sessionEnd,
  sessionGet,
  sessionGoalClear,
  sessionGoalCreate,
  sessionGoalGet,
  sessionGoalPatch,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionMessageSend,
  sessionMessageStatus,
  sessionMessageTarget,
  sessionOpenQuestions,
  sessionOperationCancel,
  sessionOperationGet,
  sessionOperationInspect,
  sessionOperationPrepare,
  sessionOperationResolve,
  sessionOperationStop,
  sessionPoolList,
  sessionPoolOperations,
  sessionPoolProbe,
  sessionPoolRelease,
  sessionPoolResolve,
  sessionPoolSummary,
  sessionRead,
  sessionRunning,
  sessionSearch,
  sessionTurnWait,
  sessionTurnWaitMany,
};

/** Minimal capability summary retained on default `harness.list` rows (preserves `control.tools.niwaOnly`). */
const MinimalHarnessCapabilitiesSchema = z.object({
  control: z
    .object({
      goal: z.boolean().optional(),
      tools: z
        .object({
          niwaOnly: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

const HarnessSandboxSchema = z.object({
  inner: z.enum(["none", "os-optional", "os-always"]),
  supportsHarnessBox: z.boolean(),
  scope: z.enum(["shell-only", "process"]).optional(),
  note: z.string().optional(),
});

const HarnessItem = z.object({
  name: HarnessIdSchema,
  kind: HarnessKindSchema,
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  block: OptionsBlockNameSchema.optional(),
  root: z.string().min(1).optional(),
  primary: z.literal(true).optional(),
  capabilities: z.union([HarnessSidesSchema, MinimalHarnessCapabilitiesSchema]).optional(),
  options: JsonSchemaValue.optional(),
  sandbox: HarnessSandboxSchema.optional(),
  contextChannels: ContextChannelsSchema.optional(),
});

export const harnessList = actionRef("harness.list", {
  description:
    "List configured agent harnesses with kind, default model, effort, and option block name. Use session.overview for harnesses, models, and box profiles in one call, or harness.get for full schemas.",
  input: z.object({
    kind: z.string().min(1).optional().describe("Filter by harness kind (e.g. \"claude-code\", \"codex\", \"pi\")"),
    name: z.string().min(1).optional().describe("Filter by harness installation name or prefix"),
    includeCapabilities: z.boolean().optional().describe("Include full reading/control/insert capability flags"),
    includeOptions: z.boolean().optional().describe("Include kind-specific launch options JSON Schema"),
    detail: z.enum(["summary", "full"]).optional().describe("Pass \"full\" to include capabilities and options"),
    limit: z.number().int().positive().max(100).optional().describe("Max harnesses per page (default 10, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    items: z.array(HarnessItem),
    total: z.number().int().nonnegative(),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
  }),
});

export const harnessGet = actionRef("harness.get", {
  description:
    "Read one harness installation's capabilities, sandbox support, machine, and launch options JSON Schema.",
  input: z.object({
    name: HarnessIdSchema.describe("Harness installation id from harness.list"),
    detail: z.enum(["summary", "full"]).optional().describe("Include contextChannels and sandbox notes"),
  }),
  output: HarnessItem.extend({
    capabilities: HarnessSidesSchema,
    machine: MachineIdSchema,
  }),
});

const modelStatus = {
  updatedAt: z.number().optional(),
  lastError: z.string().optional(),
  refreshing: z.boolean().optional(),
};

export const harnessModelsRefresh = actionRef("harness.models.refresh", {
  description: "Refresh a harness model snapshot using the adapter timeout. Keeps the last successful snapshot on error.",
  input: z.object({ harness: HarnessIdSchema }),
  target: input => input.harness,
  output: z.object({ harness: HarnessIdSchema, total: z.number(), ...modelStatus }),
});

export const harnessModels = actionRef("harness.models", {
  description: "List models available on a harness installation (default limit 10; filter by provider or query).",
  input: z.object({
    harness: HarnessIdSchema.describe("Harness installation id from harness.list"),
    provider: z.string().min(1).optional().describe("Filter models by provider id"),
    query: z.string().min(1).optional().describe("Substring match on model id or name"),
    limit: z.number().int().positive().max(100).optional().describe("Max models per page (default 10, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  target: (input) => input.harness,
  output: z.object({
    harness: HarnessIdSchema,
    models: z.array(HarnessModelSchema),
    source: z.enum(["live", "configured"]),
    ...modelStatus,
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
  }),
});

const OverviewControlSchema = z.object({
  start: z.boolean(),
  resume: z.boolean(),
  send: z.boolean(),
  interrupt: z.boolean(),
  structuredOutput: z.boolean(),
  model: z.boolean(),
  effort: z.array(z.string()).optional(),
  modes: z.array(SessionModeSchema).optional(),
  tools: z.array(z.enum(["niwa-only", "allow"])).optional(),
  attachments: z.array(z.enum(["image", "file"])).optional(),
  delegation: z.literal(true).optional(),
  compact: z.literal(true).optional(),
  fork: z.literal(true).optional(),
  goal: z.literal(true).optional(),
});

const OverviewHarnessSchema = z.object({
  name: HarnessIdSchema,
  kind: HarnessKindSchema,
  primary: z.literal(true).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mode: SessionModeSchema.optional(),
  block: OptionsBlockNameSchema.optional(),
  root: z.string().min(1).optional(),
  reading: z.literal(true).optional(),
  control: OverviewControlSchema.optional(),
  sandbox: HarnessSandboxSchema,
  models: z.array(HarnessModelSchema).optional(),
  modelsSource: z.enum(["live", "configured"]).optional(),
  modelsTotal: z.number().int().nonnegative().optional(),
  modelsUpdatedAt: z.number().optional(),
  refreshing: z.boolean().optional(),
  modelsError: z.string().min(1).optional(),
});

const OverviewActiveSessionSchema = z.object({
  id: NiwaSessionIdSchema,
  harness: z.string().min(1),
  model: z.string().optional(),
  cwd: z.string().optional(),
  run: z.string().optional(),
});

const TurnOperation = z.string().min(1);

/** The fields of `session.start`: every other key of its input is an options block. */
const SessionStartFields = z.object({
  harness: z.string().min(1).optional().describe("Harness installation id from harness.list unless a profile supplies it"),
  profile: z.string().min(1).optional().describe("Named session profile from session.overview. Excludes model and effort overrides."),
  prompt: PromptInputSchema.describe("Initial prompt string or { sections } (\"\" starts idle)"),
  attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Image or file attachments for first turn"),
  effects: TurnEffectsSchema.optional().describe("Retry/turn effects for tracked turns"),
  model: z.string().min(1).optional().describe("Model id override (see session.overview or harness.models)"),
  effort: z.string().min(1).optional().describe("Reasoning effort level supported by harness"),
  mode: SessionModeSchema.optional().describe("Permission mode (\"ask\", \"auto\", or \"full\")"),
  context: ContextModeSchema.optional().describe("Context mode (\"isolated\" default, \"project\", or \"owner\")"),
  cwd: z.string().min(1).optional().describe("Working directory (auto-filled by CLI/MCP when omitted)"),
  visible: VisibleActionsInputSchema.optional().describe("MCP exposure ({ actions, disabledTools })"),
  box: SessionBoxSchema.optional().describe("Sandbox policy ({allow}, {only}, \"harness\", or false)"),
  tools: ToolsModeSchema.optional().describe("Harness tool policy (\"all\", \"niwa-only\", or { allow })"),
  operation: z.string().min(1).max(200).optional().describe("Idempotency key for safe retries"),
  schema: JsonSchemaValue.optional().describe("JSON Schema validating the first turn's answer"),
  stuckAfter: z.number().int().positive().optional().describe("Inactivity threshold in ms before marking turn stuck"),
  goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal the first prompt runs inside (objective inferred from the prompt)"),
  background: z
    .boolean()
    .optional()
    .describe("Opt internal host/handler sessions out of background work (sessions.running reports origin system only for background sessions)"),
  mcpTurnFence: z.literal(true).optional().describe("Enable per-turn MCP authorization for an idle managed Pi session"),
  persistent: z
    .boolean()
    .optional()
    .describe("Keep session alive past the calling workflow run (parents its grant to the run's installer/parent instead of the ephemeral run)"),
  waitMs: TurnTimeout.describe("Wait up to this many ms for the first turn to settle and return result (ignored on empty prompt; timeout leaves turn running)"),
  detail: z.enum(["summary", "full"]).optional().describe("Include full launch metadata and duplicate handle fields"),
});

const ProfileSchema = SessionStartFields.pick({
  harness: true, model: true, effort: true, mode: true, context: true, box: true, tools: true, mcpTurnFence: true,
}).extend({
  harness: z.string().min(1),
  description: z.string().min(1),
  vendor: z.string().min(1).optional(),
  options: OptionBlocksSchema.optional(),
}).strict();
export type SessionProfile = z.input<typeof ProfileSchema>;
export type SessionProfiles = Readonly<Record<string, SessionProfile>>;

export function defineProfiles<T extends SessionProfiles>(profiles: T): T {
  z.record(z.string().min(1), ProfileSchema).parse(profiles);
  return profiles;
}

/** The names of the fields of `session.start`, so the rest of an input is known as its blocks. */
export const SESSION_START_FIELDS: readonly string[] = Object.keys(SessionStartFields.shape);

export const sessionStart = actionRef("session.start", {
  description:
    "Launch a managed agent session on a harness and optionally send its first turn (returns immediately by default; wait via CLI `niwa wait`, or pass waitMs). Discover harnesses, models, and boxes in one call via session.overview (or harness.list / session.box-profiles).",
  input: withBlocks(SessionStartFields),
  target: (input) => input.harness,
  output: z.object({
    session: NiwaSessionIdSchema,
    ref: z.string().min(1),
    receipt: DeliveryReceiptSchema.optional(),
    handle: SessionTurnHandle.optional(),
    result: TurnWaitResult.optional(),
    operation: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    mode: SessionModeSchema.optional(),
    context: ContextModeSchema.optional(),
    sandbox: z.string().min(1).optional(),
    environmentRevision: z.string().min(1).optional(),
  }),
});

export const sessionSleep = actionRef("session.sleep", {
  description: "Evict an idle managed process, retaining its native session and grant for the next turn.",
  input: z.object({ session: SessionRefInput }),
  output: z.object({ evicted: z.boolean() }),
});

export const sessionReopen = actionRef("session.reopen", {
  description: "Start a new managed session with the ended session's native conversation as context. Requires session.read and session.start.",
  input: z.object({
    session: SessionRefInput,
    prompt: z.string().optional(),
    goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal the reopened session's prompt runs inside"),
    visible: VisibleActionsInputSchema.optional(),
    waitMs: TurnTimeout,
  }),
  output: sessionStart.output,
});

export const sessionResume = actionRef("session.resume", {
  description:
    "Resume a session, cold-launching its harness process if exited and optionally delivering a follow-up prompt (returns immediately by default; wait via CLI `niwa wait`).",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    prompt: PromptInputSchema.optional().describe("Optional follow-up prompt (returns handle for session.turn-wait)"),
    goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal a follow-up prompt runs inside"),
    effort: z.string().min(1).optional().describe("Reasoning effort override"),
    context: ContextModeSchema.optional().describe("Context mode on cold launch (\"isolated\", \"project\", \"owner\")"),
    visible: VisibleActionsInputSchema.optional().describe("Narrowed MCP actions and disabled harness tools"),
    mcpTurnFence: z.literal(true).optional().describe("Enable per-turn MCP authorization on an idle cold resume"),
    waitMs: TurnTimeout.describe("Wait up to this many ms for the prompt turn to settle and return result (ignored without a prompt; timeout leaves turn running)"),
    detail: z.enum(["summary", "full"]).optional().describe("Include full launch and duplicate handle fields"),
  }),
  output: z.object({
    resumed: z.boolean(),
    session: NiwaSessionIdSchema.optional(),
    ref: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    mode: SessionModeSchema.optional(),
    context: ContextModeSchema.optional(),
    coldLaunch: z.boolean().optional(),
    operation: z.string().min(1).optional(),
    receipt: DeliveryReceiptSchema.optional(),
    handle: SessionTurnHandle.optional(),
    result: TurnWaitResult.optional(),
  }),
});

/** Summary of one named sandbox profile available for `session.start` `box` requests. */
export const BoxProfileSummarySchema = z.object({
  name: z.string().min(1),
  source: z.enum(["built-in", "host", "host-override"]),
  sensitive: z.boolean().optional(),
  use: z.array(z.string()).optional(),
});

const OverviewBoxSchema = z.object({
  adapter: z.string().min(1),
  defaultBox: SessionBoxDefaultSchema,
  defaultByHarness: z.record(z.string(), SessionBoxDefaultSchema).optional(),
  builtins: z.array(z.enum(["project", "toolchains"])),
  profiles: z.object({
    host: z.array(z.string().min(1)).optional(),
    hostOverride: z.array(z.string().min(1)).optional(),
    builtIn: z.array(z.string().min(1)),
    sensitive: z.array(z.string().min(1)).optional(),
  }),
  profileDetails: z.array(BoxProfileSummarySchema).optional(),
});

export const sessionOverview = actionRef("session.overview", {
  description:
    "Get a compact launch overview in one call: configured harnesses with capabilities and available models, sandbox box profiles, and active sessions. Call this first before session.start.",
  input: z.object({
    harnesses: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Filter to specific harness installation ids (omit for all)"),
    includeModels: z
      .boolean()
      .optional()
      .describe("Include cached models per harness (default false)"),
    modelsPerHarness: z
      .number()
      .int()
      .positive()
      .max(50)
      .optional()
      .describe("Max models returned per harness (default 10, max 50)"),
    detail: z
      .enum(["summary", "full"])
      .optional()
      .describe("Pass \"full\" for model display names/context windows, harness roots, profile model/effort, and box profile use rules"),
  }),
  output: z.object({
    harnesses: z.array(OverviewHarnessSchema),
    profiles: z.array(
      z.object({
        name: z.string(),
        harness: z.string(),
        description: z.string(),
        vendor: z.string().optional(),
        model: z.string().min(1).optional(),
        effort: z.string().min(1).optional(),
      }),
    ),
    hint: z.string(),
    box: OverviewBoxSchema,
    sessions: z.object({
      running: z.number().int().nonnegative(),
      idle: z.number().int().nonnegative(),
      active: z.array(OverviewActiveSessionSchema).optional(),
    }),
  }),
});

export const sessionBoxProfiles = actionRef("session.box-profiles", {
  description:
    "List sandbox adapter defaults and named box profiles for session.start (default limit 10; pass name or detail for profile rules).",
  input: z.object({
    name: z.string().min(1).optional().describe("Filter by profile name or prefix"),
    source: z.enum(["built-in", "host", "host-override"]).optional().describe("Filter by profile source (built-in or host)"),
    sensitive: z.boolean().optional().describe("Filter to sensitive profiles"),
    detail: z.enum(["summary", "full"]).optional().describe("Include full use rules on profiles"),
    limit: z.number().int().positive().max(100).optional().describe("Max profiles per page (default 10, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: z.object({
    adapter: z.string().min(1),
    defaultBox: SessionBoxDefaultSchema,
    defaultByHarness: z.record(z.string(), SessionBoxDefaultSchema).optional(),
    builtins: z.array(z.enum(["project", "toolchains"])),
    profiles: z.array(BoxProfileSummarySchema),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
  }),
});

const TurnSendInput = z.object({
  effects: TurnEffectsSchema.optional().describe("Retry/turn effects for this turn"),
  session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
  message: z.string().describe("Message text to send"),
  goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal the prompt runs inside"),
  attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Image or file attachments"),
  into: z.literal("turn").optional().describe("Pass \"turn\" to steer into an active turn"),
  operation: TurnOperation.max(200).optional().describe("Idempotency key for safe retries"),
  schema: JsonSchemaValue.optional().describe("JSON Schema validating the turn's answer"),
});

export const sessionSend = actionRef("session.send", {
  description:
    "Send or queue a message into a session (returns immediately by default; wait via CLI `niwa wait`). Pass track=true or schema for a handle, and operation for safe retries.",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    message: z.string().describe("Message text to deliver or queue"),
    goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal the prompt runs inside"),
    attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Image or file attachments"),
    into: z.literal("turn").optional().describe("Pass \"turn\" to steer into an active turn"),
    operation: TurnOperation.max(200).optional().describe("Idempotency key preventing duplicate sends on retry"),
    schema: JsonSchemaValue.optional().describe("JSON Schema validating the turn's answer"),
    track: z.boolean().optional().describe("Return a durable handle for session.turn-wait"),
    waitMs: TurnTimeout.describe("Wait up to this many ms for the turn to settle and return result (implies track=true; timeout leaves turn running)"),
    effects: TurnEffectsSchema.optional().describe("Retry/turn effects applied to tracked turn"),
  }),
  output: z.object({
    receipt: DeliveryReceiptSchema,
    handle: SessionTurnHandle.optional(),
    result: TurnWaitResult.optional(),
  }),
});

export const sessionTurnSend = actionRef("session.turn-send", {
  description: "Send a tracked message turn to a session and return a durable handle immediately (wait via CLI `niwa wait`).",
  input: TurnSendInput,
  output: z.object({ receipt: DeliveryReceiptSchema, handle: SessionTurnHandle }),
});

export const sessionTurnSubmit = actionRef("session.turn-submit", {
  description: "Persist a tracked turn intent into the host admission queue and return a durable handle immediately before dispatch.",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    operation: TurnOperation.max(200).describe("Caller idempotency key for this logical turn"),
    message: z.string().describe("Message text to deliver when admitted"),
    attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Image or file attachments"),
    schema: JsonSchemaValue.optional().describe("JSON Schema validating the turn's answer"),
    effects: TurnEffectsSchema.optional().describe("Retry/turn effects for this turn"),
  }),
  output: z.object({ handle: SessionTurnHandle }),
});

export const sessionTurn = actionRef("session.turn", {
  description:
    "Send a prompt turn to a session and wait for settlement by default. Pass wait=false to return a turn handle immediately.",
  blocking: true,
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    prompt: PromptInputSchema.describe("Prompt text or structured { sections }"),
    goal: GoalRequestSchema.optional().describe("Optional operator one-shot goal the prompt runs inside"),
    into: z.literal("turn").optional().describe("Pass \"turn\" to steer into an active turn"),
    schema: JsonSchemaValue.optional().describe("JSON Schema validating the turn's answer"),
    attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Image or file attachments"),
    wait: z.boolean().optional().describe("Wait for settlement (default true; false returns handle)"),
    timeoutMs: TurnTimeout.describe("Wait timeout in ms (timeout leaves turn running)"),
    operation: TurnOperation.max(200).optional().describe("Idempotency key for safe retries"),
    effects: TurnEffectsSchema.optional().describe("Retry/turn effects for this turn"),
  }),
  output: z.object({
    receipt: DeliveryReceiptSchema,
    handle: SessionTurnHandle,
    result: TurnWaitResult.optional(),
  }),
});

export const sessionAskAndWait = actionRef("session.ask-and-wait", {
  description:
    "Send a tracked message to a session and wait for its turn outcome, returning the handle to wait again on timeout.",
  blocking: true,
  input: TurnSendInput.extend({
    timeoutMs: TurnTimeout.describe("Wait timeout in ms (default 30000 outside workflows)"),
  }),
  output: z.object({ handle: SessionTurnHandle, result: TurnWaitResult }),
});

export const sessionAsk = actionRef("session.ask", {
  description:
    "Ask a session a prompt and return a validated JSON value matching schema (via native structured output or submit-answer).",
  blocking: true,
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    prompt: PromptInputSchema.describe("Question prompt string or { sections }"),
    schema: JsonSchemaValue.describe("JSON Schema the returned value must satisfy"),
    context: ContextModeSchema.optional().describe("Context mode if cold-launched (\"isolated\", \"project\", \"owner\")"),
  }),
  output: z.object({ value: z.unknown() }),
});

export const sessionDelegationGet = actionRef("session.delegation.get", {
  description: "Read the live subagent delegation tree of a running session (default 20 members; pass cursor for more).",
  input: z.object({
    session: SessionRefInput.describe("Session id (s-...) or { harness, native } ref"),
    limit: z.number().int().positive().max(100).optional().describe("Max tree members per page (default 20, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor from previous nextCursor"),
  }),
  output: DelegationGetResultSchema.extend({
    totalMembers: z.number().int().nonnegative().optional(),
    hasMore: z.literal(true).optional(),
    nextCursor: z.string().min(1).optional(),
  }),
});

export const sessionDelegationStop = actionRef("session.delegation.stop", {
  description: "Stop all delegated subagents of a session, or one targeted subagent via targetSessionId.",
  input: z.object({
    session: SessionRefInput.describe("Root session id (s-...) or { harness, native } ref"),
    targetSessionId: z.string().min(1).optional().describe("Specific delegated subagent id (omit to stop tree)"),
    limit: z.number().int().positive().max(100).optional().describe("Max stopped ids returned per page (default 20, max 100)"),
    cursor: z.string().min(1).optional().describe("Pagination cursor for stored stop receipt"),
  }),
  output: z.object({
    receipt: DelegationStopReceiptSchema.extend({
      stoppedCount: z.number().int().nonnegative().optional(),
      hasMore: z.literal(true).optional(),
      nextCursor: z.string().min(1).optional(),
    }),
  }),
});

export const sessionDelegationMessage = actionRef("session.delegation.message", {
  description: "Send a live steer message to a running delegated subagent.",
  input: z.object({
    session: SessionRefInput.describe("Root session id (s-...) or { harness, native } ref"),
    targetSessionId: z.string().min(1).describe("Target delegated subagent session id"),
    text: z.string().describe("Steer message text"),
    clientRequestId: z.string().min(1).optional().describe("Optional client idempotency id"),
  }),
  output: DelegationMessageResultSchema,
});

export const sessionDelegationTranscript = actionRef("session.delegation.transcript", {
  description: "Read paginated transcript updates from a delegated subagent (default limit 20, max 100).",
  input: z.object({
    session: SessionRefInput.describe("Root session id (s-...) or { harness, native } ref"),
    targetSessionId: z.string().min(1).describe("Target delegated subagent session id"),
    limit: z.number().int().min(1).max(100).optional().describe("Max updates per page (default 20, max 100)"),
    before: z.string().min(1).optional().describe("Cursor from previous page for older updates"),
  }),
  output: DelegationTranscriptResultSchema,
});

export const sessionFork = actionRef("session.fork", {
  description:
    "Fork an idle session into a new independent warm child session when supported by its harness. The parent session remains live and unchanged.",
  input: z.object({
    session: SessionRefInput.describe("Parent session id (s-...) or { harness, native } ref"),
    at: z
      .string()
      .min(1)
      .max(256)
      .optional()
      .describe(
        "Optional native boundary to fork from (harness-specific entry, message, or turn id). Omit to fork at the current head.",
      ),
  }),
  output: z.object({
    session: NiwaSessionIdSchema,
    ref: SessionRefSchema,
    parent: NiwaSessionIdSchema,
    parentRef: SessionRefSchema,
    harness: z.string().min(1),
    mode: SessionModeSchema.optional(),
    context: ContextModeSchema.optional(),
    cwd: z.string().optional(),
    at: z.string().optional(),
  }),
});
