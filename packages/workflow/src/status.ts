/**
 * What a run is now, projected deterministically from the journal via `RunStore`.
 */

import { shortRun } from "@niwa-labs/core";
import type { JournalReader, RecordId } from "@niwa-labs/core";

import {
  InFlight,
  PendingOperations,
  PhaseProgress,
  PhaseState,
  RunEntry,
  RunHold,
  RunOutcome,
  RunState,
  RunStatus,
} from "./contracts.ts";
import { runStoreOf } from "./run-store.ts";
import type { HoldState, ManualPauseState, RunRecordState, RunStore } from "./run-store.ts";
import { waitingFor } from "./waiting.ts";

export {
  InFlight,
  PendingOperations,
  PhaseProgress,
  PhaseState,
  RunEntry,
  RunHold,
  RunOutcome,
  RunState,
  RunStatus,
} from "./contracts.ts";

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
  const lineage: Pick<RunStatus, "resumedFrom" | "supersededBy" | "continuedFrom" | "continuedTo"> = {
    ...(state.resumedFrom === undefined ? {} : { resumedFrom: state.resumedFrom }),
    ...(state.supersededBy === undefined ? {} : { supersededBy: state.supersededBy }),
    ...(state.continuedFrom === undefined ? {} : { continuedFrom: state.continuedFrom }),
    ...(state.continuedTo === undefined ? {} : { continuedTo: state.continuedTo }),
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
    ...(state?.startedSeq === undefined ? {} : { sourceSeq: state.startedSeq }),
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
