/**
 * What a run is now, projected deterministically from the journal via `RunStore`.
 */

import { shortRun } from "@niwa-labs/core";
import type { JournalReader, RecordId } from "@niwa-labs/core";
import { PendingExternalItemSchema } from "@niwa-labs/plugin";
import { z } from "zod";

import { WorkflowPhase } from "./language.ts";
import { RunId, RunOutcome } from "./records.ts";
import { runStoreOf } from "./run-store.ts";
import type { HoldState, ManualPauseState, RunRecordState, RunStore } from "./run-store.ts";
import { waitingFor } from "./waiting.ts";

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
});
export type RunStatus = z.infer<typeof RunStatus>;

/** Was the run ever asked for? */
export function runExists(journal: JournalReader, run: string): boolean {
  return runStoreOf(journal).has(run);
}

/** Every run, in the order it was first asked for. */
export function runIds(journal: JournalReader): string[] {
  return runStoreOf(journal).ids();
}

/** The hold of a run that stands: asked for and not released. */
export function activeHold(journal: JournalReader, run: string): HoldState | undefined {
  return runStoreOf(journal).get(run)?.hold;
}

/** The runs a run started (via `parent` or grant inheritance). */
export function childRunsOf(journal: JournalReader, run: string): string[] {
  return runStoreOf(journal).childrenOf(run);
}

/** The run that started a run, when a run did. */
export function parentRunOf(journal: JournalReader, run: string): string | undefined {
  return runStoreOf(journal).parentOf(run);
}

/** The hold that holds a run: its own, or a hold of the tree of a run above it. */
export function holdOver(journal: JournalReader, run: string): HoldState | undefined {
  return runStoreOf(journal).holdOver(run);
}

/** The manual pause (or deadline pause) standing on a run, if any. */
export function activeManualPause(journal: JournalReader, run: string): ManualPauseState | undefined {
  return runStoreOf(journal).get(run)?.manualPause;
}

/** The deadline a pause says the run reached, when it is the pause of a deadline. */
export function deadlineReached(pause: ManualPauseState): number | undefined {
  return pause.kind === "deadline" ? pause.deadline : undefined;
}

/** The moment the deadline of a run comes now: the latest extension, else the one it started with. */
export function deadlineOf(journal: JournalReader, run: string): number | undefined {
  return runStoreOf(journal).get(run)?.deadline;
}

/** Write/irreversible operations currently in flight for a run. */
function inFlightOf(store: RunStore, run: string): InFlight[] {
  return store
    .inFlightNonWaitSteps(run)
    .filter((step): step is typeof step & { effect: "write" | "irreversible" } => step.effect === "write" || step.effect === "irreversible")
    .map((step) => ({
      run,
      key: step.key,
      action: step.action,
      effect: step.effect,
      operationId: step.operationId,
    }));
}

/** The hold of a run as its status shows it: what is still going in it and, for a tree, in the runs below it. */
function holdStatusOf(store: RunStore, run: string): RunHold | undefined {
  const hold = store.get(run)?.hold;
  if (hold === undefined) return undefined;
  const runs = [run];
  for (let at = 0; hold.tree && at < runs.length; at++) {
    for (const child of store.childrenOf(runs[at] ?? "")) if (!runs.includes(child)) runs.push(child);
  }
  const inFlight = runs.flatMap((one) => inFlightOf(store, one));
  return { id: String(hold.id), state: inFlight.length === 0 ? "held" : "holding", tree: hold.tree, inFlight };
}

/** A run paused at its deadline: only more time or a cancel answers it. */
function atDeadline(
  run: string,
  reached: number,
  manualPause: NonNullable<RunStatus["manualPause"]>,
  requests: string[],
  lineage: Pick<RunStatus, "resumedFrom" | "supersededBy">,
): RunStatus {
  const reason = `the run reached its deadline at ${new Date(reached).toISOString()}`;
  return { run, state: "paused", reason, choices: ["extend", "cancel"], manualPause, requests, revisable: true, ...lineage };
}

/** Is `branch` inside `outer`: a branch made (at any depth) by a group `outer` started? `""` is the script itself. */
const inside = (branch: string, outer: string): boolean => branch !== outer && (outer === "" || branch.startsWith(`${outer}.`));

/** The phase plan of a run, projected from `RunStore`. */
export function phasesOf(journal: JournalReader, run: string, status: Pick<RunStatus, "state" | "outcome">, store?: RunStore): PhaseProgress[] | undefined {
  const state = (store ?? runStoreOf(journal)).get(run);
  if (state === undefined) return undefined;
  const declared = state.declaredPhases;
  if (declared === undefined) return undefined;
  if (state.started === undefined) return declared.map((phase) => ({ ...phase, state: "ahead" }));
  const indexOf = (title: string): number => declared.findIndex((phase) => phase.title === title);
  const reached = new Set([...state.reachedPhases].map(indexOf).filter((index) => index >= 0));
  const done = status.state === "finished" && status.outcome?.status === "done";
  const current = new Set<number>();
  if (!done) {
    const branches = new Map<string, number>();
    for (const [branch, title] of state.branchPhases) {
      branches.set(branch, indexOf(title));
    }
    for (const [branch, index] of branches) {
      if (index >= 0 && ![...branches.keys()].some((other) => inside(other, branch))) current.add(index);
    }
  }
  const first = Math.min(...current);
  return declared.map((phase, index): PhaseProgress => ({
    ...phase,
    state: current.has(index) ? "current" : reached.has(index) && index < first ? "done" : "ahead",
  }));
}

/** Project the current status of a run from `RunStore` (or `journal`). */
export function statusOf(journal: JournalReader, run: string, store?: RunStore): RunStatus {
  const folded = store ?? runStoreOf(journal);
  const own = stateOf(folded, run);
  const hold = holdStatusOf(folded, run);
  const status = hold === undefined ? own : { ...own, hold };
  const phases = phasesOf(journal, run, status, folded);
  const plan = phases === undefined ? {} : { currentPhases: phases.filter((phase) => phase.state === "current").map((phase) => phase.title), phases };
  if (status.state !== "running") return { ...status, ...plan };
  const waiting = waitingFor(journal, run, status.requests, folded);
  return {
    ...status,
    ...plan,
    ...(waiting === undefined ? {} : { waiting }),
  };
}

function manualPauseView(store: RunStore, state: RunRecordState): NonNullable<RunStatus["manualPause"]> | undefined {
  const manual = state.manualPause;
  if (manual === undefined) return undefined;
  const inFlight = store.inFlightNonWaitSteps(state.run).length;
  const reached = manual.kind === "deadline";
  const isPaused = inFlight === 0 && (state.started !== undefined || reached || state.openWaits.size > 0);
  return {
    id: String(manual.id),
    state: isPaused ? "paused" : "requested",
    ...(manual.kind === undefined ? {} : { kind: manual.kind }),
  };
}

function stateOf(store: RunStore, run: string): RunStatus {
  const state = store.get(run);
  const requests = store.openRequestsOf(run);
  if (state === undefined) return { run, state: "running", requests, revisable: true };
  const lineage: Pick<RunStatus, "resumedFrom" | "supersededBy"> = {
    ...(state.resumedFrom === undefined ? {} : { resumedFrom: state.resumedFrom }),
    ...(state.supersededBy === undefined ? {} : { supersededBy: state.supersededBy }),
  };

  if (state.finished !== undefined) {
    const outcome = state.finished.outcome;
    const revisable = state.supersededBy === undefined && outcome.status !== "cancelled" && outcome.status !== "superseded";
    return { run, state: "finished", outcome, requests, revisable, ...lineage };
  }

  const manualPause = manualPauseView(store, state);
  const control = manualPause === undefined ? {} : { manualPause };

  if (state.paused !== undefined) {
    return {
      run,
      state: "paused",
      reason: state.paused.reason,
      ...(state.paused.choices === undefined ? {} : { choices: state.paused.choices }),
      requests,
      revisable: true,
      ...control,
      ...lineage,
    };
  }

  if (state.manualPause !== undefined && manualPause !== undefined) {
    const reached = deadlineReached(state.manualPause);
    if (reached !== undefined) {
      return atDeadline(run, reached, manualPause, requests, lineage);
    }
    if (manualPause.state === "paused") {
      return { run, state: "paused", reason: "manually paused", manualPause, requests, revisable: true, ...lineage };
    }
    return { run, state: "running", manualPause, requests, revisable: true, ...lineage };
  }

  return { run, state: "running", requests, revisable: true, ...lineage };
}

const cut = (text: string, width: number): string => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= width ? line : `${line.slice(0, width - 1)}…`;
};

/** The name of a run for a list: its label, else the file it runs without the directory and the extension. */
export function nameOfRun(journal: JournalReader, run: string, store?: RunStore): string {
  const state = (store ?? runStoreOf(journal)).get(run);
  if (state === undefined) return run;
  const data = state.requested;
  return data.label ?? (data.file.split("/").at(-1) ?? data.file).replace(/\.[^.]+$/, "");
}

/** What a list of runs says of the phases a run is in: `Review (1/3), Fix (2/3)`. */
function phaseLine(status: RunStatus): string {
  const phases = status.phases ?? [];
  return phases
    .flatMap((phase, index) => (phase.state === "current" ? [`${phase.title} (${String(index + 1)}/${String(phases.length)})`] : []))
    .join(", ");
}

/** What a list of runs says of how a run ended: the result, the error, cancelled, or superseded. */
function outcomeLine(outcome: RunOutcome): string {
  switch (outcome.status) {
    case "done":
      return outcome.result === null ? "" : JSON.stringify(outcome.result);
    case "failed":
      return `failed: ${outcome.error.message}`;
    case "cancelled":
      return "cancelled";
    case "superseded":
      return `superseded by ${shortRun(outcome.by)}`;
  }
}

/** A few words of what a run is up to or how it ended. */
function aboutRun(status: RunStatus): string {
  return status.state === "paused" ? (status.reason ?? "") : status.outcome !== undefined ? outcomeLine(status.outcome) : phaseLine(status);
}

/** A run of a list as fields: what a page needs to group and show runs without reading each one. */
export const RunEntry = z.object({
  boxed: z.boolean().optional(),
  run: z.string(),
  name: z.string(),
  state: RunState,
  /** The directory the run was started for; absent for a run started with none. */
  directory: z.string().optional(),
  workflow: z.string().optional(),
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

/** One run of the list, as fields. */
export function runEntry(journal: JournalReader, run: string, store?: RunStore): RunEntry {
  const folded = store ?? runStoreOf(journal);
  const status = statusOf(journal, run, folded);
  const state = folded.get(run);
  const data = state?.requested;
  return {
    run,
    name: nameOfRun(journal, run, folded),
    ...(data && { boxed: data.box === true }),
    ...(data?.workflow && { workflow: data.workflow }),
    ...(status.phases && { phases: status.phases }),
    ...(status.waiting && { waiting: status.waiting }),
    ...(status.manualPause && { manualPause: true }),
    state: status.state,
    ...(data?.directory === undefined ? {} : { directory: data.directory }),
    requestedAt: new Date(state?.requestedAt ?? 0).toISOString(),
    about: cut(aboutRun(status), 120),
    requests: status.requests.length,
  };
}

/**
 * One line of a list of runs: the id, the name, the state, a few words of what it is up to or how
 * it ended, the questions it asked, and for a paused run the command that answers its pause.
 */
export function runLine(journal: JournalReader, run: string, store?: RunStore): string {
  const folded = store ?? runStoreOf(journal);
  const status = statusOf(journal, run, folded);
  const short = shortRun(run);
  const about = aboutRun(status);
  const choices = status.choices ?? [];
  const resolve =
    status.state !== "paused"
      ? ""
      : status.manualPause?.kind === "deadline" && choices.includes("extend")
        ? `extend: niwa workflow.extend --run ${short} --by MS | niwa workflow.cancel --run ${short}`
        : status.manualPause !== undefined && choices.length === 0
          ? `continue: niwa workflow.continue --run ${short} --pause ${status.manualPause.id}`
          : choices.length === 1 && choices[0] === "cancel"
            ? `resolve: niwa workflow.revise --run ${short} --file F | niwa workflow.cancel --run ${short}`
            : `resolve: niwa workflow.resume --run ${short} --choice ${choices.join("|")}`;
  // A run that is going shows its question in what it waits for.
  const open = status.requests.length === 0 || status.state === "running" ? "" : `asks: ${status.requests.join(",")}`;
  return [short, nameOfRun(journal, run, folded), status.state, cut(about, 60), status.waiting ?? "", open, resolve]
    .filter((part) => part !== "")
    .join("  ");
}

export type { RecordId };
