/**
 * Pure browser-safe Zod contracts shared between the workflow host/records and the Cockpit UI.
 */

import { IdText, idSchema } from "@niwa-labs/core";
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

/** How a run ended: with the result the script returned, with an error, by a cancel, or superseded by a revision. */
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

export const RunStatus = z.object({
  run: z.string(),
  state: RunState,
  /** A pause that holds the run at its next boundary: one asked for, or (`kind: "deadline"`) the run's deadline that came. */
  manualPause: z.object({ id: z.string(), state: z.enum(["requested", "paused"]), kind: z.literal("deadline").optional() }).optional(),
  /** The hold of the run, while one stands. */
  hold: RunHold.optional(),
  /** How the run ended, for a run that finished. */
  outcome: RunOutcome.optional(),
  /** Why the run paused. */
  reason: z.string().optional(),
  /**
   * What may be answered to the pause: `workflow.resume` with one of these; at a deadline,
   * `extend` (`workflow.extend`) or `cancel` (`workflow.cancel`).
   */
  choices: z.array(z.string()).optional(),
  /** Legacy field kept optional for wire compatibility; native runs have no host invocation. */
  invocation: z.string().optional(),
  /** The questions the run asked that nobody has answered yet. */
  requests: z.array(z.string()),
  /** The phases the run is in now, in the declared order. Absent when the script declares none. */
  currentPhases: z.array(z.string()).optional(),
  /** The phases the script declares, in order, each done, current or ahead. Absent when it declares none. */
  phases: z.array(PhaseProgress).optional(),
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
export type RunStatus = z.infer<typeof RunStatus>;

/** A run of a list as fields: what a page needs to group and show runs without reading each one. */
export const RunEntry = z.object({
  boxed: z.boolean().optional(),
  run: z.string(),
  name: z.string(),
  state: RunState,
  /** The directory the run was started for; absent for a run started with none. */
  directory: z.string().optional(),
  workflow: z.string().optional(),
  /** Journal sequence of the run's `workflow.run.started` record (for verified source lookup). */
  sourceSeq: z.number().int().positive().optional(),
  phases: z.array(PhaseProgress).optional(),
  waiting: z.string().optional(),
  manualPause: z.boolean().optional(),
  /** When the run was last asked for: its start, or the resume that began it again. */
  requestedAt: z.iso.datetime(),
  /** A few words of what the run is up to or how it ended. */
  about: z.string(),
  /** The questions the run asked that nobody has answered yet. */
  requests: z.number().int().nonnegative(),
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
  waitEvent: z.string().optional(),
  dueAt: ReceivedAt.optional(),
  /** A predictable timer.fired filter: empty matches the next scheduled timer. */
  timerName: z.string().optional(),
  /** The step belongs to a superseded attempt. */
  historical: z.boolean().optional(),
  startedAt: ReceivedAt,
  endedAt: ReceivedAt.optional(),
  status: z.enum(["running", "paused", "completed", "failed", "unknown", "skipped", "cancelled"]),
  session: SessionId.optional(),
  sequence: z.number().optional(),
  endSequence: z.number().optional(),
  sessionResult: z.enum(["sent", "queued", "handled", "completed", "ended", "no-answer", "invalid-answer", "timed-out", "closed", "already-closed"]).optional(),
  sessionEndRecord: z.string().optional(),
  /** The declared phase the step belongs to, when the script named one. */
  phase: z.string().optional(),
  /** The call has an effect: it was made under a contract other than repeat, so running it again repeats the effect. */
  effect: z.boolean().optional(),
  /** A later start of the run took this step's answer instead of making the call again. */
  reused: z.boolean().optional(),
});
export type WorkflowStep = z.infer<typeof WorkflowStep>;

export const WorkflowInspection = z.object({
  run: RunId,
  status: RunStatus,
  diagnosis: WorkflowDiagnosis.optional(),
  observedAt: ReceivedAt.optional(),
  origin: z.object({
    file: z.string(),
    args: z.unknown().optional(),
    label: z.string().optional(),
    workflow: WorkflowId.optional(),
    version: WorkflowVersion.optional(),
    installation: InstallationId.optional(),
    directory: z.string().optional(),
    requestedAt: ReceivedAt,
    sourceSeq: z.number().optional(),
    startedAt: ReceivedAt.optional(),
    finishedAt: ReceivedAt.optional(),
  }),
  sessions: z.array(z.object({
    boxed: z.boolean().optional(),
    id: SessionId,
    ref: z.string(),
    parentSession: z.string().optional(),
    startedAt: ReceivedAt,
    startSequence: z.number().optional(),
    end: z.object({ at: ReceivedAt, sequence: z.number(), record: z.string() }).optional(),
    usage: UsageTotalsSchema.optional(),
  })),
  /** Aggregated token, cache and USD spend totals across sessions of this run that reported usage. */
  usage: UsageTotalsSchema.optional(),
  /** The phases the script declares, in order, each done, current or ahead, with the steps that named it. Empty when it declares none. */
  phases: z.array(PhaseProgress.extend({ steps: z.array(WorkflowStep) })),
  /** The steps that named no phase. */
  steps: z.array(WorkflowStep),
});
export type WorkflowInspection = z.infer<typeof WorkflowInspection>;

/** The share of runs that ended `done` with no human input, or null when no run ended. */
const Rate = z.number().min(0).max(1).nullable();

/** A spread of durations in milliseconds. */
export const Spread = z.object({ n: z.number().int(), p50: z.number(), p90: z.number(), max: z.number() });
export type Spread = z.infer<typeof Spread>;

/** What the runs of a workflow, or of one version of it, came to. */
export const Measures = z.object({
  runs: z.number().int(),
  outcomes: z.object({
    done: z.number().int(),
    failed: z.number().int(),
    cancelled: z.number().int(),
    paused: z.number().int(),
    running: z.number().int(),
  }),
  /** The runs that ended `done` with no question to a human, no answered pause and no permission asked of the starter. */
  clean: z.number().int(),
  /** `clean` over the runs that ended (done, failed, cancelled). */
  cleanRate: Rate,
  /** From the request of a run to its end, over the runs that ended. Absent when none ended. */
  duration: Spread.optional(),
  /** Where the time of the runs that ended went, summed. `other` is what the rest leaves of the wall time. */
  time: z.object({
    agentMs: z.number(),
    humanMs: z.number(),
    /** Of `humanMs`: the questions of the script (`ask`). */
    askMs: z.number(),
    /** Of `humanMs`: what the sessions asked their starter (permissions, questions). */
    reverseMs: z.number(),
    timerMs: z.number(),
    otherMs: z.number(),
  }),
  /** The steps that failed and paused a run, and the runs that ended `failed`, by the phase the run was in. */
  failures: z.array(z.object({ phase: z.string().nullable(), count: z.number().int() })),
  /** The `ask()` calls, by harness and the model the session ran (null until the harness named it). */
  agentCalls: z.array(
    z.object({
      harness: z.string(),
      model: z.string().nullable(),
      calls: z.number().int(),
      failed: z.number().int(),
      ms: z.number(),
      usage: UsageTotalsSchema.optional(),
    }),
  ),
  /** Token, cache, and USD spend totals across turns of these runs that reported usage. Absent when none did. */
  usage: UsageTotalsSchema.optional(),
  /** Token, cache, and USD spend totals per run, for runs whose turns reported usage. Absent when none did. */
  runUsage: z.array(z.object({ run: RunId, usage: UsageTotalsSchema })).optional(),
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

export const StatsInput = z.object({
  /** One registered workflow, by its id or a text that names it. Absent: every workflow. */
  id: IdText.optional(),
  /** With `id`: only these two versions (a version or a unique start of one), in this order. */
  compare: z.tuple([z.string().min(1), z.string().min(1)]).optional(),
  /** Only the runs asked for at or after this moment, in milliseconds since the epoch. */
  since: z.number().int().nonnegative().optional(),
});
export type StatsInput = z.infer<typeof StatsInput>;

export const StatsOutput = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("all"),
    total: Measures,
    workflows: z.array(z.object({ subject: StatsSubject, measures: Measures })),
    caveats: z.array(z.string()),
  }),
  z.object({
    scope: z.literal("workflow"),
    id: WorkflowId,
    total: Measures,
    /** The versions that ran, the earliest first; with `compare`, the two it names. */
    versions: z.array(VersionStats),
    caveats: z.array(z.string()),
  }),
]);
export type StatsOutput = z.infer<typeof StatsOutput>;
