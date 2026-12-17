/**
 * The actions of the workflow module, as typed references: name, description and the two schemas.
 *
 * A caller imports these to call a workflow action with input and output checked by the type
 * checker, on the host and on a client. The module's factory builds its real actions from the same
 * references (`action(workflowStart, { recovery, run })`).
 */

import { z } from "zod";

import { EntityDescription, FieldChunkSchema, IdText, actionRef } from "@niwa-labs/core";

import {
  InspectSection,
  Measures,
  RevisionSummary,
  RunEntry,
  RunState,
  RunStatus,
  StatsInput,
  StatsOutput,
  StatsSubject,
  VersionStats,
  WorkflowInspection,
  WorkflowPhases,
  WorkflowStep,
} from "./contracts.ts";
import type { UsageTotals } from "./contracts.ts";
import {
  Builtin,
  CheckProblem,
  ContractHash,
  EmittedRecord,
  FlowCall,
  InstallationId,
  JsonSchemaValue,
  RunId,
  Subscription,
  TrialVersion,
  WorkflowId,
  WorkflowVersion,
} from "./records.ts";

export {
  CompactPhaseProgress,
  InspectSection,
  Measures,
  RevisionSummary,
  RunEntry,
  RunState,
  RunStatus,
  StatsInput,
  StatsOutput,
  StatsSubject,
  VersionStats,
  WorkflowInspection,
  WorkflowStep,
} from "./contracts.ts";
export type { UsageTotals };

/** An absolute path: a POSIX root, or a drive letter and a separator. */
const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/])/;

const CursorField = z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor");

export const StartInput = z.object({
  id: IdText.optional().describe("Registered workflow id (wf-...; mutually exclusive with file)"),
  version: WorkflowVersion.optional().describe("Specific 64-hex version hash (with id; defaults to latest)"),
  file: z.string().optional().describe("Unregistered workflow script path (mutually exclusive with id)"),
  args: z.unknown().optional().describe("Input arguments validated against workflow input schema"),
  label: z.string().optional().describe("Human-readable run label"),
  box: z.boolean().optional().describe("Run the workflow script runner process in an empty sandbox"),
  directory: z
    .string()
    .regex(ABSOLUTE_PATH, "a directory is an absolute path")
    .optional()
    .describe("Absolute project directory path for Cockpit grouping"),
  concurrency: z.number().int().positive().optional().describe("Max concurrent branches per parallel scope"),
  limits: z
    .object({ depth: z.number().int().positive().optional(), deadline: z.number().int().positive().optional() })
    .optional()
    .describe("Run tree bounds ({depth?, deadline?} in ms)"),
  allow: z.array(z.string().min(1)).optional().describe("Grant rules narrowing the run below its declared uses"),
  wait: z.boolean().optional().describe("Wait for run to finish or pause (default false)"),
  timeoutMs: z.number().int().positive().optional().describe("Max wait duration in ms with wait=true (default 60000)"),
  includeResult: z.boolean().optional().describe("Include full outcome result payload when settled"),
});

export const RunInput = z.object({
  run: z.string().describe("Workflow run id (run-...)"),
});

/** Run again the steps from one on: a step key, the key prefix of a branch or a scope, or the title of a phase. */
const From = z.string().min(1);

export const ResumeInput = z.object({
  run: z.string().describe("Workflow run id (run-...)"),
  choice: z
    .enum(["retry", "skip", "cancel", "recheck"])
    .optional()
    .describe('Pause resolution ("retry", "skip", "cancel", or "recheck")'),
  from: From.optional().describe("Step key, branch/scope prefix, or phase title to recompute from"),
  detail: z.enum(["summary", "full"]).optional().describe("Include per-step reused/rerun revision breakdown"),
});

export const ReviseInput = z.object({
  run: z.string().describe("Workflow run id (run-...) to supersede"),
  file: z.string().optional().describe("Edited script path"),
  id: IdText.optional().describe("Registered workflow id (wf-...)"),
  version: WorkflowVersion.optional().describe("Target registered version hash"),
  latest: z.boolean().optional().describe("Use latest registered version of the run's workflow"),
  from: From.optional().describe("Step key, branch/scope prefix, or phase title to recompute from"),
  detail: z.enum(["summary", "full"]).optional().describe("Include per-step reused/rerun revision breakdown"),
});

export const RunOutput = z.object({ run: RunId, finished: z.boolean() });

/** What a start answers: the run, and with `wait` where it got to. */
export const StartOutput = RunOutput.merge(RunStatus.partial().omit({ run: true }));

export const WaitInput = z.object({
  run: z.string().describe("Workflow run id (run-...) from workflow.start or workflow.runs"),
  timeoutMs: z.number().int().positive().optional().describe("Max wait duration in ms (default 60000)"),
  includeResult: z.boolean().optional().describe("Include full outcome result payload when finished"),
});

export const InspectInput = z.object({
  run: z.string().describe("Workflow run id (run-...) from workflow.runs"),
  section: InspectSection.optional().describe('Paginate "steps", "phases", "sessions", "origin", "diagnosis", or "revision"'),
  step: z.string().min(1).optional().describe("Inspect one exact step attempt by step id or key"),
  historical: z.boolean().optional().describe("Include superseded prior step attempts (default false)"),
  includePrompt: z.boolean().optional().describe("Include unclipped agent step prompts"),
  includeArgs: z.boolean().optional().describe("Include full workflow origin args"),
  includeResult: z.boolean().optional().describe("Include full outcome and step session results"),
  field: z.enum(["prompt", "args", "result"]).optional().describe('Step field ("prompt", "args", "result") for chunked read'),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for chunked step field read"),
  maxBytes: z.number().int().min(1024).max(65536).optional().describe("Max UTF-8 bytes per chunk (1024-65536)"),
  limit: z.number().int().min(1).max(100).optional().describe("Max items in selected section (default 10, max 100)"),
  cursor: CursorField,
});

export const RunsInput = z.object({
  state: RunState.optional().describe('Filter by state ("running", "paused", or "finished")'),
  workflow: z.string().min(1).optional().describe("Filter by registered workflow id (wf-...)"),
  directory: z.string().min(1).optional().describe("Filter by project directory path"),
  timer: z.string().min(1).optional().describe("Filter by triggering timer name (from timer.fired)"),
  since: z.number().int().nonnegative().optional().describe("Only runs requested at or after epoch ms"),
  limit: z.number().int().min(1).max(200).optional().describe("Max runs per page (default 20, max 200)"),
  cursor: CursorField,
});

export const RunsOutput = z.object({
  entries: z.array(RunEntry),
  total: z.number().int().nonnegative(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

/** What a revision found: summary by default, full per-step breakdown with `detail: "full"`. */
export const Revision = RevisionSummary;

export const CheckInput = z.object({
  file: z.string().describe("Path to workflow TypeScript file"),
  includeSchemas: z.boolean().optional().describe("Include extracted input, output, and emits JSON Schemas (default false)"),
  section: z.enum(["errors", "warnings", "emits"]).optional().describe('Paginate "errors", "warnings", or "emits"'),
  limit: z.number().int().min(1).max(100).optional().describe("Max diagnostics per page (default 10, max 100)"),
  cursor: CursorField,
});

/** One error of a check, with its place in the file. */
export const CheckError = CheckProblem;

/** What a script declares: its description, its schemas as JSON Schema, and the hash of the two schemas. */
export const ScriptContract = z.object({
  description: z.string().optional(),
  /** What the script takes: absent for a script with no `input` and for a script with `on`, which is given the record. */
  input: JsonSchemaValue.optional(),
  /** What the script returns: absent when it returns nothing. */
  output: JsonSchemaValue.optional(),
  contract: ContractHash,
});

/** A check: the errors, and what the script declares when its schemas could be read. */
export const CheckOutput = ScriptContract.partial().extend({
  /** The records the script emits: the name it gives each, its type `wf.<name>.<record>`, and the JSON Schema of its data. */
  emits: z.array(EmittedRecord).optional(),
  emitsTotal: z.number().int().nonnegative().optional(),
  /** The phases the script declares, in order. */
  phases: WorkflowPhases.optional(),
  file: z.string(),
  ok: z.boolean(),
  errors: z.array(CheckError).optional(),
  errorsTotal: z.number().int().nonnegative().optional(),
  /** What the check could not settle, such as an `ask()` call whose harness is known only when the script runs; absent when there is none. */
  warnings: z.array(CheckError).optional(),
  warningsTotal: z.number().int().nonnegative().optional(),
  /** Explicit retrieval pointer when input/output/emits JSON Schemas were omitted by default. */
  schemasHint: z.string().optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  note: z.literal("described, the script was not run"),
});

export const GuideInput = z.object({
  section: z
    .enum(["overview", "guide", "actions", "declarations"])
    .optional()
    .describe('Guide slice ("overview", "guide", "actions", or "declarations")'),
  prefix: z.string().min(1).optional().describe('Filter actions/declarations by name prefix (e.g. "forge.")'),
  names: z
    .array(z.string().min(1))
    .max(40)
    .optional()
    .describe("Exact action names to generate TypeScript declarations for"),
  includeGenerated: z.boolean().optional().describe("Include dynamic flow.* and session.start.* actions"),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset for oversized single declaration"),
  maxBytes: z.number().int().min(1024).max(65536).optional().describe("Max UTF-8 bytes per declaration chunk (default 16384)"),
  limit: z.number().int().min(1).max(40).optional().describe("Max actions/chapters per page (default 10, max 40)"),
  cursor: CursorField,
});

export const GuideOutput = z.object({
  section: z.enum(["overview", "guide", "actions", "declarations"]),
  overview: z.string().optional(),
  guideSections: z.array(z.object({ id: z.string(), title: z.string() })).optional(),
  groups: z.array(z.object({ prefix: z.string(), count: z.number().int().positive() })).optional(),
  generatedFamilies: z.array(z.object({ prefix: z.enum(["flow.", "session.start."]), count: z.number().int().positive() })).optional(),
  triggers: z.array(z.string()).optional(),
  nextStep: z.string().optional(),
  chapters: z.array(z.object({ id: z.string(), title: z.string(), content: z.string() })).optional(),
  actions: z.array(z.object({ name: z.string(), description: z.string(), input: z.string() })).optional(),
  declarations: z.string().optional(),
  chunk: FieldChunkSchema.optional(),
  truncated: z.literal(true).optional(),
  total: z.number().int().nonnegative().optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

export const ReviseOutput = RunOutput.extend({ superseded: RunId, revision: Revision });

export const ResumeOutput = RunOutput.extend({ superseded: RunId.optional(), revision: Revision.optional() });

export const workflowStart = actionRef("workflow.start", {
  description:
    "Start a one-off workflow run from a registered workflow id or script file (returns run id immediately by default; wait via CLI `niwa wait`). Use workflow.install for event triggers.",
  input: StartInput,
  output: StartOutput,
});

export const workflowResume = actionRef("workflow.resume", {
  description:
    "Answer a paused workflow run (choice: retry/skip/cancel/recheck) or replay from a step/branch/phase key while reusing prior side-effect outcomes.",
  input: ResumeInput,
  output: ResumeOutput,
});

/** What a pause may say: which run, and with `effects: "deny"` a hold instead of a pause at a boundary. */
export const PauseInput = z.object({
  run: z.string().describe("Workflow run id (run-...)"),
  effects: z.literal("deny").optional().describe('Pass "deny" to block writes/irreversible steps without full pause'),
  tree: z.boolean().optional().describe('With effects="deny", also hold descendant child runs'),
});

export const workflowPause = actionRef("workflow.pause", {
  description:
    'Pause a workflow run at the next step boundary, or pass effects="deny" to hold writes while letting reads continue.',
  input: PauseInput,
  output: RunStatus,
});

export const BuiltinTrialInput = z.strictObject({
  limit: z.number().int().min(1).max(100).optional().describe("Max pinned entries returned per page (default 10, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor for stored trial receipt"),
});

export const workflowBuiltinTrial = actionRef("workflow.builtin.trial", {
  description: "Pin candidate built-in workflow versions for an approved suite trial run and its child runs.",
  input: BuiltinTrialInput,
  output: z.object({
    entries: z.array(TrialVersion),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const BuiltinPromoteInput = z.strictObject({
  limit: z.number().int().min(1).max(100).optional().describe("Max promoted versions returned per page (default 10, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor for stored promotion receipt"),
});

export const workflowBuiltinPromote = actionRef("workflow.builtin.promote", {
  description: "Promote all candidate built-in workflow versions pinned by the current suite run if proposals are unchanged.",
  input: BuiltinPromoteInput,
  output: z.object({
    status: z.enum(["promoted", "stale"]),
    run: RunId,
    versions: z.array(z.object({ workflow: WorkflowId, version: WorkflowVersion })),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const workflowContinue = actionRef("workflow.continue", {
  description: "Release a manual pause or write-hold on a workflow run by its pause id.",
  input: z.object({
    run: z.string().describe("Workflow run id (run-...)"),
    pause: z.string().min(1).describe("Manual pause or hold id from RunStatus"),
  }),
  output: RunStatus,
});

export const workflowRevise = actionRef("workflow.revise", {
  description:
    "Replay a workflow run against an edited script or target version, reusing unchanged prefix steps without repeating side effects.",
  input: ReviseInput,
  output: ReviseOutput,
});

/** What a stop names: the run, and a branch, scope or step of it by its key prefix; with none, the whole run. */
export const StopInput = z.object({
  run: z.string().describe("Workflow run id (run-...)"),
  at: z.string().min(1).optional().describe("Step key or branch/scope prefix (omit for whole run)"),
  force: z.boolean().optional().describe("Also stop shielded cleanup scopes under prefix"),
  reason: z.string().min(1).optional().describe("Audit reason recorded for stopped steps"),
});

export const workflowStop = actionRef("workflow.stop", {
  description:
    "Cancel a specific step, branch, or scope prefix within a run (or the whole run when at is omitted). Spares shielded scopes unless force=true.",
  input: StopInput,
  output: RunOutput,
});

export const workflowExtend = actionRef("workflow.extend", {
  description: "Extend a workflow run's deadline by milliseconds, resuming it if paused at its deadline.",
  input: z.object({
    run: z.string().describe("Workflow run id (run-...)"),
    by: z.number().int().positive().describe("Milliseconds to add to the run's deadline (or from now)"),
  }),
  output: RunStatus,
});

export const workflowCancel = actionRef("workflow.cancel", {
  description: "Cancel a workflow run and interrupt all sessions it started.",
  input: z.object({
    run: z.string().describe("Workflow run id (run-...) to cancel"),
  }),
  output: RunOutput,
});

export const workflowWait = actionRef("workflow.wait", {
  description: "Wait for a workflow run to finish or pause (timeout returns current running state without error).",
  blocking: true,
  input: WaitInput,
  output: RunStatus,
});

export const workflowInspect = actionRef("workflow.inspect", {
  description:
    "Inspect a workflow run's status, diagnosis, usage, and active steps. Omits historical attempts and full prompts/args by default; pass section, historical, or includePrompt/includeArgs.",
  input: InspectInput,
  output: WorkflowInspection,
});

export const workflowRuns = actionRef("workflow.runs", {
  description:
    "List workflow runs with state, phase progress, and pause/request info, newest first (default limit 20; filter by state, workflow, directory, or timer).",
  input: RunsInput,
  output: RunsOutput,
});

export const workflowCheck = actionRef("workflow.check", {
  description:
    "Type-check a workflow script file against caller grants without executing it, returning errors and warnings. Omits input/output/emits JSON Schemas by default; pass includeSchemas=true to include them.",
  input: CheckInput,
  output: CheckOutput,
});

export const workflowGuide = actionRef("workflow.guide", {
  description:
    "Read workflow authoring docs and TypeScript action declarations. Returns compact overview by default; pass section, prefix, or names for declarations.",
  input: GuideInput,
  output: GuideOutput,
});

export const InstallInput = z.object({
  id: IdText.optional().describe("Registered workflow id (wf-...; mutually exclusive with file)"),
  file: z.string().optional().describe("Workflow script path (mutually exclusive with id)"),
  description: EntityDescription.describe("One-line installation summary (3-60 chars)"),
  box: z.boolean().optional().describe("Run triggered workflow script processes in an empty sandbox"),
  limit: z.number().int().min(1).max(100).optional().describe("Max trigger filters returned per page (default 10, max 100)"),
  cursor: CursorField,
});

export const UninstallInput = z.object({
  id: IdText.describe("Installation id (sub-...) from workflow.installation.list"),
});

/** An installation as `workflow.installation.get` shows it. */
export const Installation = z.object({
  id: InstallationId,
  description: EntityDescription,
  workflow: WorkflowId.optional(),
  version: WorkflowVersion.optional(),
  on: z.array(Subscription),
  totalOn: z.number().int().nonnegative().optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  /** Present when `detail: "full"`. */
  file: z.string().optional(),
  hash: z.string().optional(),
  contract: ContractHash.optional(),
  /** Present when `detail: "full"` or `includeSchemas: true`. */
  uses: z.array(z.string()).optional(),
  /** Present when `includeSchemas: true`. */
  input: JsonSchemaValue.optional(),
  output: JsonSchemaValue.optional(),
  /** Why its runs do not start: the workflow it installed is broken. */
  broken: z.string().optional(),
  /** The built-in it is, and the plugin that ships it: it is not uninstalled by hand. */
  builtin: Builtin.optional(),
});

export const workflowInstall = actionRef("workflow.install", {
  description:
    "Subscribe a registered workflow id or script file to start runs automatically on matching journal trigger events.",
  input: InstallInput,
  output: z.object({
    id: InstallationId,
    profile: z.string(),
    on: z.array(Subscription),
    totalOn: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const workflowUninstall = actionRef("workflow.uninstall", {
  description: "Remove a user workflow event subscription and empty its access profile without stopping active runs.",
  input: UninstallInput,
  output: z.object({ id: InstallationId }),
});

export const InstallationListInput = z.object({
  workflow: WorkflowId.optional().describe("Filter by target workflow id (wf-...)"),
  plugin: z.string().min(1).optional().describe("Filter built-in installations by owning plugin"),
  detail: z.enum(["summary", "full"]).optional().describe('Pass "full" to include file paths and hashes'),
  limit: z.number().int().min(1).max(100).optional().describe("Max installations per page (default 10, max 100)"),
  cursor: CursorField,
});

export const InstallationListItem = z.object({
  id: InstallationId,
  description: EntityDescription,
  workflow: WorkflowId.optional(),
  version: WorkflowVersion.optional(),
  builtin: Builtin.optional(),
  broken: z.literal(true).optional(),
  /** Present when `detail: "full"`. */
  file: z.string().optional(),
  hash: z.string().optional(),
  on: z.array(Subscription).optional(),
});

export const workflowInstallationList = actionRef("workflow.installation.list", {
  description:
    "List active event-triggered workflow installations (default limit 10; use workflow.installation.get for trigger filters).",
  input: InstallationListInput,
  output: z.object({
    items: z.array(InstallationListItem),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const InstallationGetInput = z.object({
  id: IdText.describe("Installation id (sub-...) or unique fragment"),
  detail: z.enum(["summary", "full"]).optional().describe("Include file path, 64-hex hashes, and uses rules"),
  includeSchemas: z.boolean().optional().describe("Include input and output JSON Schemas"),
  limit: z.number().int().min(1).max(100).optional().describe("Max trigger filters per page (default 10, max 100)"),
  cursor: CursorField,
});

export const workflowInstallationGet = actionRef("workflow.installation.get", {
  description:
    "Read a workflow installation's trigger filters and target workflow by id or fragment. Pass detail or includeSchemas for hashes and contracts.",
  input: InstallationGetInput,
  output: Installation,
});

export const RegisterInput = z.object({
  file: z.string().describe("Path to workflow TypeScript file"),
  id: IdText.optional().describe("Existing user workflow id (wf-...) to append a version to"),
  limit: z.number().int().min(1).max(100).optional().describe("Max rechecked dependents per page (default 10, max 100)"),
  cursor: CursorField,
});

export const workflowRegister = actionRef("workflow.register", {
  description:
    "Register a workflow script file (or add a version to an existing user workflow id) and expose it as flow.<id>.",
  input: RegisterInput,
  output: z.object({
    id: WorkflowId,
    version: WorkflowVersion,
    description: EntityDescription,
    /** Whether this version is new: registering the same version again changes nothing. */
    added: z.boolean(),
    /** Dependent workflows rechecked after a contract change; omitted when none. */
    rechecked: z.array(z.object({ id: WorkflowId, version: WorkflowVersion, ok: z.boolean() })).optional(),
    recheckedTotal: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

/** One version of a registered workflow, as `workflow.get` shows it. */
export const WorkflowVersionEntry = z.object({
  version: WorkflowVersion,
  /** The file the version was registered from. */
  file: z.string(),
  /** The copy of its code niwa keeps in its home: what the version runs from. Absent when niwa holds no copy of it. */
  stored: z.string().optional(),
  /** Present only when different from the top-level workflow description. */
  description: EntityDescription.optional(),
  input: JsonSchemaValue.optional(),
  output: JsonSchemaValue.optional(),
  uses: z.array(z.string()).optional(),
  calls: z.array(FlowCall).optional(),
  /** The record types it declares in `emits`; omitted when empty. */
  emits: z.array(EmittedRecord).optional(),
  /** The records that start it once it is installed; omitted when empty. */
  on: z.array(Subscription).optional(),
  /** The phases it declares, in order; omitted when empty. */
  phases: WorkflowPhases.optional(),
  /** Why it does not start, when it is broken. */
  broken: z.string().optional(),
  /** A candidate version of a gated built-in: not accepted yet, it is started only by name of its version. */
  candidate: z.literal(true).optional(),
  /** A candidate superseded by another proposal before acceptance. */
  superseded: z.literal(true).optional(),
});

export const WorkflowListInput = z.object({
  prefix: z.string().min(1).optional().describe("Filter by workflow id or built-in name prefix"),
  plugin: z.string().min(1).optional().describe("Filter built-in workflows by owning plugin name"),
  broken: z.boolean().optional().describe("Filter to broken (true) or healthy (false) workflows"),
  detail: z.enum(["summary", "full"]).optional().describe('Pass "full" to include phase titles and installations'),
  limit: z.number().int().min(1).max(100).optional().describe("Max workflows per page (default 10, max 100)"),
  cursor: CursorField,
});

export const WorkflowListItem = z.object({
  id: WorkflowId,
  description: EntityDescription,
  version: WorkflowVersion,
  builtin: Builtin.optional(),
  /** Count of registered versions when greater than 1. */
  versionsCount: z.number().int().min(2).optional(),
  /** Count of active installations when greater than 0. */
  installationsCount: z.number().int().positive().optional(),
  candidate: z.literal(true).optional(),
  broken: z.literal(true).optional(),
  /** Phase titles without detail prose (present when `detail: "full"`). */
  phases: z.array(z.object({ title: z.string().min(1) })).optional(),
  /** Active installation ids (present when `detail: "full"` and non-empty). */
  installations: z.array(InstallationId).optional(),
});

export const workflowList = actionRef("workflow.list", {
  description:
    "List registered workflows with latest version and built-in owner (default limit 10). Use workflow.get for version schemas and triggers.",
  input: WorkflowListInput,
  output: z.object({
    items: z.array(WorkflowListItem),
    total: z.number().int().nonnegative(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const WorkflowGetInput = z.object({
  id: IdText.describe("Workflow id (wf-...) or unique fragment"),
  version: WorkflowVersion.optional().describe("Read one exact 64-hex version hash"),
  allVersions: z.boolean().optional().describe("Paginate historical superseded versions (default false)"),
  includeSchemas: z.boolean().optional().describe("Include input, output, and emits JSON Schemas"),
  section: z.enum(["overview", "versions", "installations"]).optional().describe('Paginate "versions" or "installations"'),
  limit: z.number().int().min(1).max(50).optional().describe("Max items when paginating history (default 10, max 50)"),
  cursor: CursorField,
});

export const workflowGet = actionRef("workflow.get", {
  description:
    "Read a registered workflow's latest accepted and candidate versions. Pass version, allVersions, or includeSchemas for history and full contracts.",
  input: WorkflowGetInput,
  output: z.object({
    id: WorkflowId,
    description: EntityDescription,
    totalVersions: z.number().int().nonnegative(),
    versions: z.array(WorkflowVersionEntry),
    installations: z.array(InstallationId).optional(),
    totalInstallations: z.number().int().nonnegative().optional(),
    builtin: Builtin.optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
  }),
});

export const workflowStats = actionRef("workflow.stats", {
  description:
    "Read aggregate workflow run outcomes, durations, token usage, and failure breakdowns. Omits per-run series and caveats by default; pass id, section, or includeCaveats.",
  input: StatsInput,
  output: StatsOutput,
});
