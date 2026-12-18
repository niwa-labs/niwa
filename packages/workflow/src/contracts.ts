/**
 * Pure browser-safe Zod contracts shared between the workflow host/records and the Cockpit UI.
 */

import { FieldChunkSchema, IdText, JsonValueSchema, idSchema } from "@niwa-labs/core";
import { z } from "zod";

import { WorkflowDiagnosis } from "./diagnosis-schema.ts";

/** The id of a run: `run-3fa9c2`, issued by niwa. */
export const RunId = idSchema("run");
export type RunId = z.infer<typeof RunId>;

/** The id of a registered workflow: `wf-a3f9c2`, issued at its first registration. */
export const WorkflowId = idSchema("workflow");
export type WorkflowId = z.infer<typeof WorkflowId>;

/** The id of an installation: `sub-3fa9c2`, issued when the script is installed. */
export const InstallationId = idSchema("subscription");
export type InstallationId = z.infer<typeof InstallationId>;

/** A version of a workflow: the sha256 of its source closure, the entry file and the local files it imports. */
export const WorkflowVersion = z.string().regex(/^[0-9a-f]{64}$/, "a version is a sha256 in hex").brand<"WorkflowVersion">();
export type WorkflowVersion = z.infer<typeof WorkflowVersion>;

/** The hash of the contract of a script: its input and output schemas, as the host reads them. */
export const ContractHash = z.string().regex(/^[0-9a-f]{64}$/, "a contract hash is a sha256 in hex").brand<"ContractHash">();
export type ContractHash = z.infer<typeof ContractHash>;

/** A field of a value that did not pass a schema. */
export const Issue = z.object({ path: z.string(), message: z.string() });
export type Issue = z.infer<typeof Issue>;

/** How a run ended in the journal: with the result the script returned, with an error, by a cancel, or superseded by a revision. */
export const RunOutcome = z.discriminatedUnion("status", [
  /** The script returned, and what it returned passes its `output`. */
  z.object({ status: z.literal("done"), result: z.json() }),
  /** The run ended with no result of the script: what it returned does not pass its `output`. */
  z.object({
    status: z.literal("failed"),
    error: z.object({ code: z.literal("output-invalid"), message: z.string(), issues: z.array(Issue) }),
  }),
  z.object({ status: z.literal("cancelled") }),
  z.object({ status: z.literal("superseded"), by: RunId }),
]);
export type RunOutcome = z.infer<typeof RunOutcome>;

/** Outcome as projected in compact status/inspect responses (supports preview + read pointer when result is omitted or oversized). */
export const StatusOutcome = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("done"),
    result: z.json().optional(),
    resultPreview: z.string().optional(),
    truncated: z.literal(true).optional(),
    totalBytes: z.number().int().nonnegative().optional(),
    readHint: z.string().optional(),
  }),
  z.object({
    status: z.literal("failed"),
    error: z.object({ code: z.literal("output-invalid"), message: z.string(), issues: z.array(Issue) }),
  }),
  z.object({ status: z.literal("cancelled") }),
  z.object({ status: z.literal("superseded"), by: RunId }),
]);
export type StatusOutcome = z.infer<typeof StatusOutcome>;

/** A phase a script declares in `workflow({ phases })`: a title, and a line of what is done in it. */
export const WorkflowPhase = z.strictObject({
  title: z.string().regex(/\S/, "a phase has a title"),
  detail: z.string().min(1).optional(),
});
export type WorkflowPhase = z.infer<typeof WorkflowPhase>;

/** The phases of a script, in the order they come: `phase(title)` names one by its title, so no two share one. */
export const WorkflowPhases = z.array(WorkflowPhase).superRefine((phases, ctx) => {
  const seen = new Set<string>();
  for (const [index, phase] of phases.entries()) {
    if (seen.has(phase.title)) ctx.addIssue({ code: "custom", path: [index, "title"], message: `the phase "${phase.title}" is declared twice` });
    seen.add(phase.title);
  }
});
export type WorkflowPhases = z.infer<typeof WorkflowPhases>;

/** How a branch of a group ended. */
export const ScopeOutcome = z.enum(["done", "failed", "cancelled"]);
export type ScopeOutcome = z.infer<typeof ScopeOutcome>;

/** How a group closed: its block returned, threw, or ran out of time. */
export const ScopeClosing = z.enum(["done", "failed", "deadline"]);
export type ScopeClosing = z.infer<typeof ScopeClosing>;

/** Aggregated token, cache and USD spend totals across sessions. */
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

const PendingCancelSchema = z.object({ action: z.string().min(1), input: z.record(z.string(), z.unknown()) });
const PendingExternalItemSchema = z.looseObject({ cancel: PendingCancelSchema.optional() });

/** What a run is: it goes on, it waits for a decision, or it ended. */
export const RunState = z.enum(["running", "paused", "finished"]);
export type RunState = z.infer<typeof RunState>;

/** Where a run is in a declared phase: a branch is in it now, it was passed, or it is still to come. */
export const PhaseState = z.enum(["done", "current", "ahead"]);
export type PhaseState = z.infer<typeof PhaseState>;

/** A declared phase of a run, with where the run is in it: derived from the phases its branches entered, stored nowhere. */
export const PhaseProgress = WorkflowPhase.extend({ state: PhaseState });
export type PhaseProgress = z.infer<typeof PhaseProgress>;

/** Compact phase progress without long `detail` prose, used in `workflow.runs` and `RunStatus`. */
export const CompactPhaseProgress = z.object({
  title: z.string().min(1),
  state: PhaseState,
});
export type CompactPhaseProgress = z.infer<typeof CompactPhaseProgress>;

/** An operation a run began that has not ended: what a hold waits for before it is `held`. */
export const InFlight = z.object({
  run: z.string(),
  key: z.string(),
  action: z.string(),
  effect: z.enum(["write", "irreversible"]),
  operationId: z.string().optional(),
});
export type InFlight = z.infer<typeof InFlight>;

/** What one plugin has begun outside niwa and not ended while a run is held, as the plugin lists it. */
export const PendingOperations = z.object({
  plugin: z.string(),
  /** What the operations are: "armed merges". */
  label: z.string(),
  items: z.array(PendingExternalItemSchema),
  /** Why the plugin could not be asked, when it could not: its operations are then unknown, not none. */
  unavailable: z.string().optional(),
});
export type PendingOperations = z.infer<typeof PendingOperations>;

/**
 * A hold of a run: `holding` while operations that write are still going, listed in `inFlight`,
 * and `held` once every one of them has ended. New writes are refused in both.
 */
export const RunHold = z.object({
  id: z.string(),
  state: z.enum(["holding", "held"]),
  /** The hold covers the runs this run started, at any depth. */
  tree: z.boolean(),
  inFlight: z.array(InFlight),
  /**
   * What plugins began outside niwa that is still pending, by plugin (`PENDING_EXTERNAL`): the hold
   * stops the run's writes, not these. Absent when no plugin offers any.
   */
  pending: z.array(PendingOperations).optional(),
});
export type RunHold = z.infer<typeof RunHold>;

/** Core status fields shared between `RunStatus` and `WorkflowInspection.status` (without duplicated `run` / `phases`). */
export const RunStatusCore = z.object({
  state: RunState,
  /** A pause that holds the run at its next boundary: one asked for, or (`kind: "deadline"`) the run's deadline that came. */
  manualPause: z.object({ id: z.string(), state: z.enum(["requested", "paused"]), kind: z.literal("deadline").optional() }).optional(),
  /** The hold of the run, while one stands. */
  hold: RunHold.optional(),
  /** How the run ended, for a run that finished. */
  outcome: StatusOutcome.optional(),
  /** Why the run paused. */
  reason: z.string().optional(),
  /**
   * What may be answered to the pause: `workflow.resume` with one of these; at a deadline,
   * `extend` (`workflow.extend`) or `cancel` (`workflow.cancel`). Omitted when empty.
   */
  choices: z.array(z.string()).optional(),
  /** The questions the run asked that nobody has answered yet. Omitted when empty. */
  requests: z.array(z.string()).optional(),
  /** What a run that is going waits for: `sleep nap until 14:30:00`, `ask req-…`, `session …`, `wait <type>`. */
  waiting: z.string().optional(),
  /** Whether the run can be revised (`workflow.revise`): true for any run not cancelled or superseded. */
  revisable: z.boolean().optional(),
  /** The earlier run this run superseded when born from an Amend / revision. */
  resumedFrom: RunId.optional(),
  /** The newer run that superseded this run via Amend / revision. */
  supersededBy: RunId.optional(),
  /** The earlier run that reset into this run via `continueAsNew`. */
  continuedFrom: RunId.optional(),
  /** The successor run this run reset into via `continueAsNew`. */
  continuedTo: RunId.optional(),
});
export type RunStatusCore = z.infer<typeof RunStatusCore>;

export const RunStatus = RunStatusCore.extend({
  run: z.string(),
  /** Compact declared phases (up to 10 by default, without detail); omitted when none are declared. */
  phases: z.array(CompactPhaseProgress).optional(),
  /** Total declared phases when `phases` is truncated. */
  phasesTotal: z.number().int().positive().optional(),
  /** Present when more declared phases exist beyond the compact preview. */
  phasesTruncated: z.literal(true).optional(),
  /** Exact read action invocation to inspect all declared phases when truncated. */
  phasesReadHint: z.string().optional(),
});
export type RunStatus = z.infer<typeof RunStatus>;

/** A run of a list as fields: what a page needs to group and show runs without reading each one. */
export const RunEntry = z.object({
  boxed: z.literal(true).optional(),
  run: z.string(),
  name: z.string(),
  state: RunState,
  /** The directory the run was started for; absent for a run started with none. */
  directory: z.string().optional(),
  workflow: z.string().optional(),
  /** Journal sequence of the run's `workflow.run.started` record (for verified source lookup). */
  sourceSeq: z.number().int().positive().optional(),
  /** Compact phase progress without long detail prose; omitted when no phases are declared. */
  phases: z.array(CompactPhaseProgress).optional(),
  waiting: z.string().optional(),
  manualPause: z.literal(true).optional(),
  /** When the run was last asked for: its start, or the resume that began it again. */
  requestedAt: z.iso.datetime(),
  /** A few words of what the run is up to or how it ended; omitted when empty. */
  about: z.string().optional(),
  /** Count of unanswered requests asked by the run; omitted when 0. */
  requests: z.number().int().positive().optional(),
});
export type RunEntry = z.infer<typeof RunEntry>;

const ReceivedAt = z.iso.datetime();
const SessionId = idSchema("session");

export const WorkflowStep = z.object({
  id: z.string(),
  label: z.string(),
  key: z.string(),
  action: z.string(),
  branch: z.string().optional(),
  prompt: z.string().optional(),
  promptTruncated: z.literal(true).optional(),
  promptTotalChars: z.number().int().nonnegative().optional(),
  args: z.unknown().optional(),
  argsPreview: z.string().optional(),
  argsTruncated: z.literal(true).optional(),
  argsTotalBytes: z.number().int().nonnegative().optional(),
  result: z.unknown().optional(),
  resultPreview: z.string().optional(),
  resultTruncated: z.literal(true).optional(),
  resultTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  waitEvent: z.string().optional(),
  dueAt: ReceivedAt.optional(),
  /** A predictable timer.fired filter: empty matches the next scheduled timer. */
  timerName: z.string().optional(),
  /** The step belongs to a superseded attempt. */
  historical: z.literal(true).optional(),
  startedAt: ReceivedAt,
  endedAt: ReceivedAt.optional(),
  status: z.enum(["running", "paused", "completed", "failed", "unknown", "skipped", "cancelled"]),
  session: SessionId.optional(),
  sequence: z.number().optional(),
  endSequence: z.number().optional(),
  sessionResult: z.enum(["sent", "queued", "handled", "completed", "ended", "no-answer", "invalid-answer", "timed-out", "still-running", "waiting-input", "idle", "closed", "already-closed"]).optional(),
  sessionEndRecord: z.string().optional(),
  /** The declared phase the step belongs to, when the script named one. */
  phase: z.string().optional(),
  /** The call has an effect: it was made under a contract other than repeat, so running it again repeats the effect. */
  effect: z.literal(true).optional(),
  /** A later start of the run took this step's answer instead of making the call again. */
  reused: z.literal(true).optional(),
});
export type WorkflowStep = z.infer<typeof WorkflowStep>;

/** One session observed during a run. */
export const InspectedSession = z.object({
  boxed: z.boolean().optional(),
  id: SessionId,
  ref: z.string(),
  parentSession: z.string().optional(),
  startedAt: ReceivedAt,
  startSequence: z.number().optional(),
  end: z.object({ at: ReceivedAt, sequence: z.number(), record: z.string() }).optional(),
  usage: UsageTotalsSchema.optional(),
});
export type InspectedSession = z.infer<typeof InspectedSession>;

/** One declared phase in `workflow.inspect`, referencing its step keys without duplicating full step objects. */
export const InspectedPhase = PhaseProgress.extend({
  stepKeys: z.array(z.string()).optional(),
});
export type InspectedPhase = z.infer<typeof InspectedPhase>;

/** Origin metadata of a workflow run in `workflow.inspect`. */
export const InspectedOrigin = z.object({
  file: z.string(),
  /** Isolation actually used by the script. Unknown before its first start. */
  boxed: z.boolean().optional(),
  args: z.unknown().optional(),
  argsPreview: z.string().optional(),
  argsTruncated: z.literal(true).optional(),
  argsTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  label: z.string().optional(),
  workflow: WorkflowId.optional(),
  version: WorkflowVersion.optional(),
  installation: InstallationId.optional(),
  directory: z.string().optional(),
  requestedAt: ReceivedAt,
  sourceSeq: z.number().optional(),
  startedAt: ReceivedAt.optional(),
  finishedAt: ReceivedAt.optional(),
});
export type InspectedOrigin = z.infer<typeof InspectedOrigin>;

/** Detailed reused/rerun entry in `workflow.revise` (`detail: "full"`) or `workflow.inspect({ section: "revision" })`. */
export const RevisionReusedEntry = z.object({
  key: z.string(),
  action: z.string(),
  input: JsonValueSchema.optional(),
  inputPreview: z.string().optional(),
  inputTruncated: z.literal(true).optional(),
  inputTotalBytes: z.number().int().nonnegative().optional(),
  outcome: JsonValueSchema.optional(),
  outcomePreview: z.string().optional(),
  outcomeTruncated: z.literal(true).optional(),
  outcomeTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
});
export const RevisionRerunEntry = z.object({
  key: z.string(),
  action: z.string(),
  input: JsonValueSchema.optional(),
  inputPreview: z.string().optional(),
  inputTruncated: z.literal(true).optional(),
  inputTotalBytes: z.number().int().nonnegative().optional(),
  readHint: z.string().optional(),
  reason: z.enum(["new", "changed", "unfinished", "after a change", "recomputed"]),
});

/** Revision summary or full detail. */
export const RevisionSummary = z.object({
  reusedCount: z.number().int().nonnegative(),
  rerunCount: z.number().int().nonnegative(),
  unresolvedCount: z.number().int().nonnegative().optional(),
  reusedKeys: z.array(z.string()).optional(),
  rerunKeys: z.array(z.string()).optional(),
  reused: z.array(RevisionReusedEntry).optional(),
  rerun: z.array(RevisionRerunEntry).optional(),
  unresolved: z.string().optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
  readHint: z.string().optional(),
});
export type RevisionSummary = z.infer<typeof RevisionSummary>;

export const InspectSection = z.enum([
  "overview",
  "origin",
  "status",
  "phases",
  "steps",
  "sessions",
  "diagnosis",
  "revision",
]);
export type InspectSection = z.infer<typeof InspectSection>;

export const WorkflowInspection = z.object({
  run: RunId,
  section: InspectSection.optional(),
  status: RunStatusCore.optional(),
  diagnosis: WorkflowDiagnosis.optional(),
  observedAt: ReceivedAt.optional(),
  origin: InspectedOrigin.optional(),
  sessions: z.array(InspectedSession).optional(),
  sessionsTotal: z.number().int().nonnegative().optional(),
  sessionsHasMore: z.literal(true).optional(),
  /** Direct ended turns only. Absence of a price or a report is not a recorded zero. */
  usageCoverage: z.object({
    ended: z.number().int().nonnegative(),
    reported: z.number().int().nonnegative(),
    priced: z.number().int().nonnegative(),
    incomplete: z.number().int().nonnegative(),
  }).optional(),
  /** Aggregated token, cache and USD spend totals across sessions of this run that reported usage. */
  usage: UsageTotalsSchema.optional(),
  /** Declared phases in order with current state and step keys (omitted when none declared). */
  phases: z.array(InspectedPhase).optional(),
  phasesTotal: z.number().int().nonnegative().optional(),
  /** Paginated steps (current attempts by default; pass `historical: true` for superseded attempts). */
  steps: z.array(WorkflowStep).optional(),
  stepsTotal: z.number().int().nonnegative().optional(),
  /** Count of superseded historical attempts omitted because `historical` was false. */
  historicalOmitted: z.number().int().positive().optional(),
  /** Exact single step when `step` parameter is supplied. */
  step: WorkflowStep.optional(),
  /** UTF-8 chunk when `field` parameter is supplied for a step or origin args. */
  chunk: FieldChunkSchema.optional(),
  /** Revision breakdown when `section: "revision"` is requested. */
  revision: RevisionSummary.optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});
export type WorkflowInspection = z.infer<typeof WorkflowInspection>;

/** The share of runs that ended `done` with no human input, or null when no run ended. */
const Rate = z.number().min(0).max(1).nullable();

/** A spread of durations in milliseconds. */
export const Spread = z.object({ n: z.number().int(), p50: z.number(), p90: z.number(), max: z.number() });
export type Spread = z.infer<typeof Spread>;

/** Compact non-zero outcome counters (zero counters are omitted). */
export const CompactOutcomes = z.object({
  done: z.number().int().positive().optional(),
  failed: z.number().int().positive().optional(),
  cancelled: z.number().int().positive().optional(),
  paused: z.number().int().positive().optional(),
  running: z.number().int().positive().optional(),
});
export type CompactOutcomes = z.infer<typeof CompactOutcomes>;

/** Compact non-zero time breakdown (zero entries are omitted). */
export const CompactTime = z.object({
  agentMs: z.number().positive().optional(),
  humanMs: z.number().positive().optional(),
  askMs: z.number().positive().optional(),
  reverseMs: z.number().positive().optional(),
  timerMs: z.number().positive().optional(),
  otherMs: z.number().positive().optional(),
});
export type CompactTime = z.infer<typeof CompactTime>;

/** Failure count grouped by phase. */
export const FailureStat = z.object({ phase: z.string().nullable(), count: z.number().int().positive() });
export type FailureStat = z.infer<typeof FailureStat>;

/** Agent call statistics grouped by harness and model. */
export const AgentCallStat = z.object({
  harness: z.string(),
  model: z.string().nullable(),
  calls: z.number().int(),
  failed: z.number().int().positive().optional(),
  ms: z.number().positive().optional(),
  usage: UsageTotalsSchema.optional(),
});
export type AgentCallStat = z.infer<typeof AgentCallStat>;

/** Per-run token/cost usage row (returned via `section: "runUsage"`). */
export const RunUsageStat = z.object({ run: RunId, usage: UsageTotalsSchema });
export type RunUsageStat = z.infer<typeof RunUsageStat>;

/** What the runs of a workflow, or of one version of it, came to. */
export const Measures = z.object({
  runs: z.number().int(),
  outcomes: CompactOutcomes,
  /** The runs that ended `done` with no question to a human, no answered pause and no permission asked of the starter. */
  clean: z.number().int(),
  /** `clean` over the runs that ended (done, failed, cancelled). */
  cleanRate: Rate,
  /** From the request of a run to its end, over the runs that ended. Absent when none ended. */
  duration: Spread.optional(),
  /** Where the time of the runs that ended went, summed; zero fields and all-zero object omitted. */
  time: CompactTime.optional(),
  /** Failure counts by phase; omitted when empty. */
  failures: z.array(FailureStat).optional(),
  /** Agent calls by harness and model; omitted when empty. */
  agentCalls: z.array(AgentCallStat).optional(),
  /** Token, cache, and USD spend totals across turns of these runs that reported usage. Absent when none did. */
  usage: UsageTotalsSchema.optional(),
});
export type Measures = z.infer<typeof Measures>;

/** What a row of the general view is about: a registered workflow, or a script file run without registration. */
export const StatsSubject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workflow"), id: WorkflowId }),
  z.object({ kind: z.literal("script"), file: z.string() }),
]);
export type StatsSubject = z.infer<typeof StatsSubject>;

/** The measures of one version of a workflow, with when its runs were asked for. */
export const VersionStats = z.object({
  version: WorkflowVersion,
  /** Absent for a version `compare` named that has no runs. */
  firstRunAt: z.number().int().optional(),
  lastRunAt: z.number().int().optional(),
  measures: Measures,
});
export type VersionStats = z.infer<typeof VersionStats>;

export const StatsSection = z.enum(["workflows", "versions", "runUsage", "agentCalls", "failures"]);
export type StatsSection = z.infer<typeof StatsSection>;

export const StatsInput = z.strictObject({
  id: IdText.optional().describe("Registered workflow id (wf-...) for per-version stats"),
  compare: z
    .tuple([z.string().min(1), z.string().min(1)])
    .optional()
    .describe("Pair of version hashes to compare for workflow id"),
  since: z.number().int().nonnegative().optional().describe("Include runs requested at or after epoch ms"),
  subjectKind: z
    .enum(["all", "workflow", "script"])
    .optional()
    .describe('Filter subjects ("workflow" or "script") in overview'),
  section: StatsSection.optional().describe('Detail slice ("workflows", "versions", "runUsage", "agentCalls", "failures")'),
  includeCaveats: z.boolean().optional().describe("Include static measurement caveat notes"),
  limit: z.number().int().min(1).max(100).optional().describe("Max rows in selected section (default 10, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});
export type StatsInput = z.infer<typeof StatsInput>;

export const StatsOutput = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("all"),
    section: StatsSection,
    total: Measures,
    workflows: z.array(z.object({ subject: StatsSubject, measures: Measures })).optional(),
    runUsage: z.array(RunUsageStat).optional(),
    agentCalls: z.array(AgentCallStat).optional(),
    failures: z.array(FailureStat).optional(),
    totalItems: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    caveats: z.array(z.string()).optional(),
  }),
  z.object({
    scope: z.literal("workflow"),
    id: WorkflowId,
    section: StatsSection,
    total: Measures,
    /** Set when the workflow has only one version with runs and `versions` is omitted to avoid duplicating `total`. */
    version: WorkflowVersion.optional(),
    totalVersions: z.number().int().nonnegative().optional(),
    /** The versions that ran, the earliest first; with `compare`, the two it names. */
    versions: z.array(VersionStats).optional(),
    runUsage: z.array(RunUsageStat).optional(),
    agentCalls: z.array(AgentCallStat).optional(),
    failures: z.array(FailureStat).optional(),
    totalItems: z.number().int().nonnegative().optional(),
    nextCursor: z.string().min(1).optional(),
    hasMore: z.literal(true).optional(),
    caveats: z.array(z.string()).optional(),
  }),
]);
export type StatsOutput = z.infer<typeof StatsOutput>;
