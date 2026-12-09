/**
 * The actions of the sessions module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call a session action with input and output checked by the type
 * checker, on the host and on a client. The module's factory builds its real actions from the same
 * references (`action(sessionStart, { recovery, run })`), so the schemas are one value.
 */

import { z } from "zod";
import { TurnEffectsSchema } from "./retry.ts";

import { JsonSchemaValue, actionRef } from "@niwa-labs/core";
import {
  ContextChannelsSchema,
  ContextModeSchema,
  DelegationGetResultSchema,
  DelegationMessageResultSchema,
  DelegationStopResultSchema,
  DelegationTranscriptResultSchema,
  DeliveryReceiptSchema,
  HarnessModelSchema,
  PromptAttachmentSchema,
  HarnessIdSchema,
  HarnessKindSchema,
  HarnessSidesSchema,
  MachineIdSchema,
  OptionsBlockNameSchema,
  withBlocks,
  SessionModeSchema,
  ToolsModeSchema,
} from "@niwa-labs/harness";
import { SessionBoxDefaultSchema, SessionBoxSchema } from "@niwa-labs/sandbox";

import {
  BelongingSchema,
  NiwaSessionIdSchema,
  OpenQuestionSchema,
  SESSION_LIST_DEFAULT,
  SESSION_LIST_MAX,
  SessionEntrySchema,
  SessionRefInput,
  SessionTurnHandle,
  TURN_WAIT_MANY_MAX,
  TurnSettledResult,
  TurnTimeout,
  TurnWaitResult,
  UnreadableSchema,
  sessionBelong,
  sessionEnd,
  sessionGet,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionOpenQuestions,
  sessionRead,
  sessionRunning,
  sessionSearch,
  sessionTurnWait,
  sessionTurnWaitMany,
} from "./contracts.ts";
import { PromptInputSchema } from "./prompt.ts";
import { VisibleActionsInputSchema } from "./visible.ts";

export {
  BelongingSchema,
  OpenQuestionSchema,
  SESSION_LIST_DEFAULT,
  SESSION_LIST_MAX,
  SessionEntrySchema,
  SessionRefInput,
  SessionTurnHandle,
  TURN_WAIT_MANY_MAX,
  TurnSettledResult,
  UnreadableSchema,
  sessionBelong,
  sessionEnd,
  sessionGet,
  sessionHandoff,
  sessionInterrupt,
  sessionList,
  sessionOpenQuestions,
  sessionRead,
  sessionRunning,
  sessionSearch,
  sessionTurnWait,
  sessionTurnWaitMany,
};

/**
 * A harness instance as the sessions module binds it: its name (the id its author gave), its kind, the model it is
 * pinned to, what its sides can do, and the options block a start of it takes. An instance is named by its author, so
 * it is listed and got by that name, as a direction is. Several instances may be of one kind.
 */
const HarnessItem = z.object({
  name: HarnessIdSchema,
  kind: HarnessKindSchema,
  /** The model each session of it runs unless the start names another; absent, the harness's own. */
  model: z.string().min(1).optional(),
  /** The reasoning effort each session of it runs unless the start names another; absent, the harness's own. */
  effort: z.string().min(1).optional(),
  /** What each of its sides can do: within what its kind declares, narrowed by what was found on the machine. */
  capabilities: HarnessSidesSchema,
  /** The block a start of this harness may carry; absent, it takes none. */
  block: OptionsBlockNameSchema.optional(),
  /** The schema of the options block used by workflow sessions and `session.start`. */
  options: JsonSchemaValue.optional(),
  /** What the harness's own OS sandbox confines, for choosing between niwa's outer box and `box: "harness"`. */
  sandbox: z.object({
    inner: z.enum(["none", "os-optional", "os-always"]),
    supportsHarnessBox: z.boolean(),
    scope: z.enum(["shell-only", "process"]).optional(),
    note: z.string().optional(),
  }).optional(),
  /** Instruction channels this harness's control side declares, when it has one. */
  contextChannels: ContextChannelsSchema.optional(),
});

export const harnessList = actionRef("harness.list", {
  description:
    "List the harnesses sessions are started on: the name, the kind, the model it is pinned to, what its sides can do, and the options block of each (`claude` for Claude Code) with its JSON Schema. One kind may have several. Take a name from here to start a session on it, or to get one.",
  input: z.object({}),
  output: z.object({ items: z.array(HarnessItem) }),
});

export const harnessGet = actionRef("harness.get", {
  description:
    "Get one harness by its name: its kind, its machine, the model it is pinned to, what its sides can do, the options block a start of it takes and the JSON Schema of that block. A harness with no block takes no options; the block of another kind is refused by session.start.",
  input: z.object({ name: HarnessIdSchema }),
  output: HarnessItem.extend({
    machine: MachineIdSchema,
  }),
});

export const harnessModels = actionRef("harness.models", {
  description:
    "Lists the models available on a harness installation: live from the harness when its control side supports discovery, otherwise the instance's configured default model if any.",
  input: z.object({ harness: HarnessIdSchema }),
  target: (input) => input.harness,
  output: z.object({
    harness: HarnessIdSchema,
    models: z.array(HarnessModelSchema),
    source: z.enum(["live", "configured"]),
  }),
});

const TurnOperation = z.string().min(1);

/** The fields of `session.start`: every other key of its input is an options block. */
const SessionStartFields = z.object({
  /** The harness to start the session on. */
  harness: z.string().min(1).describe("Harness installation id to launch on (discover via harness.list / harness.get)."),
  /** The prompt: plain text becomes one volatile section. */
  prompt: PromptInputSchema.describe("Initial prompt text or structured prompt sections; empty string starts a session without a first turn."),
  /** Multimodal attachments (images or files) sent with the initial prompt. */
  attachments: z.array(PromptAttachmentSchema).readonly().optional().describe("Multimodal attachments (images or files) delivered with the initial prompt; refused if unsupported by the harness."),
  /** Effects for tracked turns in this session, including the first prompt. */
  effects: TurnEffectsSchema.optional().describe("Optional retry/turn effects applied to tracked turns in this session."),
  /** The model the session runs, for its whole life; the instance's own when absent. */
  model: z.string().min(1).optional().describe("Model override for the session's lifetime; defaults to the harness installation's configured model."),
  /** The effort the session thinks with, for its whole life; the kind says which levels it takes. */
  effort: z.string().min(1).optional().describe("Reasoning effort level supported by the harness kind (check harness.get capabilities)."),
  /** The working mode of the session, for its whole life; the instance's own, else `auto`, when absent. */
  mode: SessionModeSchema.optional().describe("Working mode for the session's lifetime: 'ask', 'auto', or 'full'."),
  /** Ambient workspace/user configuration mode; defaults to `"isolated"` where supported. */
  context: ContextModeSchema.optional().describe("Context isolation mode persisted across cold resumes: 'isolated' (default), 'project', or 'owner'."),
  cwd: z.string().min(1).optional().describe("Working directory for the session; CLI and MCP auto-fill the caller's cwd when omitted."),
  /** Which niwa actions the session sees, and which harness tools are off. */
  visible: VisibleActionsInputSchema.optional().describe("Niwa actions exposed via MCP (`actions`) and harness tools to switch off (`disabledTools`)."),
  /**
   * What the session's box has besides the host's default (`allow`) or instead of it (`only`):
   * `"project"` (the working directory, writable), `"toolchains"`, a profile by its name, or a path
   * (`{ read }`, `{ write }`) or a host (`{ net }`). The profile of the installation is always in it.
   * Wider than the host's default takes the caller's `box.*` rules. `false` takes `box.plain`
   * and a plain workflow as the caller.
   */
  box: SessionBoxSchema.optional().describe("Sandbox access: omit for host/harness default, { allow } or { only } for niwa's outer box, 'harness' for the harness's own OS sandbox (requires box.harness), or false for plain workflow children; list named profiles via session.box-profiles."),
  /**
   * The tools the session may use, for its whole life: `all` (the harness's own, the default),
   * `niwa-only` (only the tools of niwa's MCP servers), or `{ allow }` (exactly these of the
   * harness's own). A harness that cannot hold a session to it refuses the start.
   */
  tools: ToolsModeSchema.optional().describe("Harness tool policy for the session's lifetime: 'all', 'niwa-only', or { allow: [...] }."),
  /**
   * The caller's own id of this start: the prompt is recorded as an input under it with what became of it, and a
   * retry with it answers the session it made instead of making another. Default: the operation of the call.
   */
  operation: z.string().min(1).max(200).optional().describe("Caller-supplied idempotency key; retrying with the same operation and input returns the existing session."),
  /**
   * Ask for JSON matching this schema, and validate the first turn's answer when it is read. A
   * prompt with no text starts no turn and so has no answer to validate: a start given both is
   * refused.
   */
  schema: JsonSchemaValue.optional().describe("JSON Schema for validating the first turn's answer (requires a non-empty prompt)."),
  /** How long, in milliseconds, a turn of the session may go with no progress before it counts as stuck; kept in its record. */
  stuckAfter: z.number().int().positive().optional().describe("Inactivity threshold in milliseconds before a running turn is considered stuck."),
});

/** The names of the fields of `session.start`, so the rest of an input is known as its blocks. */
export const SESSION_START_FIELDS: readonly string[] = Object.keys(SessionStartFields.shape);

export const sessionStart = actionRef("session.start", {
  description:
    "Starts a session. Discover harnesses and kind option blocks via `harness.list`/`harness.get`, and sandbox profiles via `session.box-profiles`. It returns as soon as the harness has named the session; until then there is a start in progress, not a session. The prompt becomes the first turn, delivered like a send: the receipt says whether it started or was queued, and the end of that turn is not waited for — the handle it answers is the one session.turn-wait takes, so two calls cover a whole question and its answer. Give `operation` to make a retry safe: the same id with the same prompt answers the session it made. Additional top-level keys named after the harness's kind (`claude` for Claude Code) hold kind-specific options for the whole life of the session; the block of another kind is refused.",
  // Every key that is not a field is the options block of the harness's kind, an object named after it: what
  // is in it is the kind's schema to check, so it is checked once the harness is known.
  input: withBlocks(SessionStartFields),
  target: (input) => input.harness,
  output: z.object({
    /** The id niwa gave the session: what every session action takes. */
    session: NiwaSessionIdSchema,
    /** The harness and the id it gave the session, `<harness> <native>`. */
    ref: z.string().min(1),
    /** What became of the prompt: the first turn started or queued. Absent when there was none. */
    receipt: DeliveryReceiptSchema.optional(),
    /** The handle of the first turn, for session.turn-wait: the prompt is its tracked turn. Absent when the prompt started no turn. */
    handle: SessionTurnHandle.optional(),
    /** The operation the prompt is recorded under: the one given, or the call's own. */
    operation: z.string().min(1),
    /** The effective working directory of the session, when known. */
    cwd: z.string().min(1).optional(),
    /** The effective reasoning effort of the session, when set. */
    effort: z.string().min(1).optional(),
    /** The effective working mode of the session, when known. */
    mode: SessionModeSchema.optional(),
    /** The effective context isolation mode persisted for this session. */
    context: ContextModeSchema.optional(),
    /** The sandbox adapter name (`nono`, `srt`, ...) or `"unboxed"`. */
    sandbox: z.string().min(1).optional(),
    /** The launch environment context revision prepared for this start, when enabled. */
    environmentRevision: z.string().min(1).optional(),
  }),
});

export const sessionResume = actionRef("session.resume", {
  description: "Resumes a session, cold-launching its process when gone and optionally delivering a follow-up prompt.",
  input: z.object({
    session: SessionRefInput.describe("Session id (`s-...`), unique prefix/suffix, or `<harness> <native>` / `{ harness, native }`."),
    prompt: PromptInputSchema.optional().describe("Optional follow-up prompt to deliver on resume; when non-empty on an idle/cold session, returns a tracked `handle` for `session.turn-wait`."),
    /** Reasoning effort level to apply when resuming; validated against the harness kind's declared levels. */
    effort: z.string().min(1).optional().describe("Reasoning effort level supported by the harness kind (check harness.get capabilities)."),
    /** Optional context isolation mode override for cold resume (defaults to the session's persisted context mode). */
    context: ContextModeSchema.optional().describe("Context isolation mode on cold resume: 'isolated', 'project', or 'owner' (defaults to persisted session mode)."),
    /** Which niwa actions the session sees, and which harness tools are off. */
    visible: VisibleActionsInputSchema.optional().describe("Optional Niwa MCP actions and disabled harness tools (cannot widen a managed session's original grant)."),
  }),
  output: z.object({
    resumed: z.boolean(),
    /** The id niwa gave the session, when niwa started it. */
    session: NiwaSessionIdSchema.optional(),
    /** The harness and native id of the resumed session, `<harness> <native>`. */
    ref: z.string().min(1).optional(),
    /** The working directory of the resumed session, when known. */
    cwd: z.string().min(1).optional(),
    /** The effective reasoning effort of the resumed session, when known. */
    effort: z.string().min(1).optional(),
    /** The working mode of the resumed session, when known. */
    mode: SessionModeSchema.optional(),
    /** The effective context isolation mode of the resumed session. */
    context: ContextModeSchema.optional(),
    /** True when the session process was gone and cold-launched on resume. */
    coldLaunch: z.boolean().optional(),
    /** The operation under which a resumed prompt was recorded, when a prompt was sent. */
    operation: z.string().min(1).optional(),
    /** What became of the resumed prompt, when one was sent. */
    receipt: DeliveryReceiptSchema.optional(),
    /** Tracked handle for `session.turn-wait`, when the resumed prompt started a tracked turn. */
    handle: SessionTurnHandle.optional(),
  }),
});

/** Summary of one named sandbox profile available for `session.start` `box` requests. */
export const BoxProfileSummarySchema = z.object({
  name: z.string().min(1),
  source: z.enum(["built-in", "host", "host-override"]),
  sensitive: z.boolean(),
  use: z.array(z.string()),
});

export const sessionBoxProfiles = actionRef("session.box-profiles", {
  description: "Lists the host's sandbox adapter, default session box access (including per-harness overrides), built-in items (`project`, `toolchains`), and named profiles available for `session.start` `box` requests.",
  input: z.object({}),
  output: z.object({
    adapter: z.string().min(1),
    defaultBox: SessionBoxDefaultSchema,
    defaultByHarness: z.record(z.string(), SessionBoxDefaultSchema).optional(),
    builtins: z.array(z.enum(["project", "toolchains"])),
    profiles: z.array(BoxProfileSummarySchema),
  }),
});

const TurnSendInput = z.object({
  effects: TurnEffectsSchema.optional(),
  session: SessionRefInput,
  message: z.string(),
  /** Multimodal attachments (images or files) delivered with this message. */
  attachments: z.array(PromptAttachmentSchema).readonly().optional(),
  into: z.literal("turn").optional(),
  /** The caller's own id of this send: a retry with it never sends the message twice. */
  operation: TurnOperation.max(200).optional(),
  /** Ask for JSON matching this schema, and validate the answer when it is read. */
  schema: JsonSchemaValue.optional(),
});

export const sessionSend = actionRef("session.send", {
  description:
    "Sends a message into a session and says what happened to it: delivered into the running turn, queued after the current turn, or started a new turn. A send that fails says whether the message was not sent (sending it again is safe) or may have been (it is never sent again by itself). Give `operation` to make a retry safe: the same id with the same message answers what became of it, and sends it only if it was not sent. Use track (or a schema) to get a handle for session.turn-wait.",
  input: TurnSendInput.extend({
    /** Keep this turn's final answer so it can be waited for later. */
    track: z.boolean().optional(),
  }),
  output: z.object({ receipt: DeliveryReceiptSchema, handle: SessionTurnHandle.optional() }),
});

export const sessionTurnSend = actionRef("session.turn-send", {
  description: "Send a message and return a durable handle for session.turn-wait.",
  input: TurnSendInput,
  output: z.object({ receipt: DeliveryReceiptSchema, handle: SessionTurnHandle }),
});

export const sessionTurn = actionRef("session.turn", {
  description:
    "Unified turn action: deliver a prompt (plain text or structured sections) with optional `into`, `schema`, and `attachments`. Waits for settlement by default (`wait: true`), or returns immediately with `{ receipt, handle }` when `wait: false`.",
  input: z.object({
    session: SessionRefInput,
    prompt: PromptInputSchema,
    into: z.literal("turn").optional(),
    schema: JsonSchemaValue.optional(),
    attachments: z.array(PromptAttachmentSchema).readonly().optional(),
    /** Wait for the turn to settle before returning (default `true`); pass `false` for split start/wait. */
    wait: z.boolean().optional(),
    timeoutMs: TurnTimeout,
    operation: TurnOperation.max(200).optional(),
    effects: TurnEffectsSchema.optional(),
  }),
  output: z.object({
    receipt: DeliveryReceiptSchema,
    handle: SessionTurnHandle,
    result: TurnWaitResult.optional(),
  }),
});

export const sessionAskAndWait = actionRef("session.ask-and-wait", {
  description: "Send a tracked message and wait for its exact turn. Keep the returned handle to wait again after a timeout.",
  input: TurnSendInput.extend({ timeoutMs: TurnTimeout }),
  output: z.object({ handle: SessionTurnHandle, result: TurnWaitResult }),
});

export const sessionAsk = actionRef("session.ask", {
  description: "Asks a session and returns a value that passed a schema. A harness with structured output answers natively; for the others the session is given the question's id in its turn and calls `submit-answer`.",
  input: z.object({
    session: SessionRefInput,
    prompt: PromptInputSchema,
    /** The schema the answer must pass, as a JSON schema. */
    schema: JsonSchemaValue,
    /** Optional context isolation mode to apply if this ask cold-resumes the session. */
    context: ContextModeSchema.optional(),
  }),
  output: z.object({ value: z.unknown() }),
});

export const sessionDelegationGet = actionRef("session.delegation.get", {
  description: "Reads the live delegation tree snapshot of a running session when the harness exposes delegation control.",
  input: z.object({ session: SessionRefInput }),
  output: DelegationGetResultSchema,
});

export const sessionDelegationStop = actionRef("session.delegation.stop", {
  description: "Stops the delegation tree or one targeted delegated subagent of a running session when the harness exposes delegation control.",
  input: z.object({
    session: SessionRefInput,
    targetSessionId: z.string().min(1).optional(),
  }),
  output: DelegationStopResultSchema,
});

export const sessionDelegationMessage = actionRef("session.delegation.message", {
  description: "Sends a live steer message to a running delegated subagent when the harness exposes delegation control.",
  input: z.object({
    session: SessionRefInput,
    targetSessionId: z.string().min(1),
    text: z.string(),
    clientRequestId: z.string().min(1).optional(),
  }),
  output: DelegationMessageResultSchema,
});

export const sessionDelegationTranscript = actionRef("session.delegation.transcript", {
  description: "Reads paginated transcript updates of a delegated subagent when the harness exposes delegation control.",
  input: z.object({
    session: SessionRefInput,
    targetSessionId: z.string().min(1),
    limit: z.number().int().min(1).max(100).optional(),
    before: z.string().min(1).optional(),
  }),
  output: DelegationTranscriptResultSchema,
});
