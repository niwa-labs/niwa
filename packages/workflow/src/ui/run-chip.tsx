/**
 * Inline workflow run link chip with a live mini workflow rail on `@niwa-labs/ui`.
 */

import { formatTarget, target, useNavigation } from "@niwa-labs/ui";
import { WorkflowRunLinkChip, type WorkState, type WorkflowRailStation } from "@niwa-labs/ui-kit";

import type { RunEntry } from "../actions.ts";
import { runSummary } from "./run-summary.ts";

/** Overall WorkState of a RunEntry, distinguishing done, failed, stopped, waiting and running. */
export function runEntryWorkState(entry: RunEntry): WorkState {
  const about = entry.about ?? "";
  if (entry.state === "finished") {
    if (about.startsWith("failed:")) return "failed";
    if (about === "cancelled" || /^superseded\b/.test(about)) return "stopped";
    return "done";
  }
  if ((entry.requests ?? 0) > 0 || entry.manualPause || entry.state === "paused") return "waiting";
  if (/^(sleep |wait )/.test(entry.waiting ?? "")) return "waiting";
  return "running";
}

/** Convert a RunEntry's declared phases into stations for WorkflowRunRail. */
export function runEntryRailStations(entry: RunEntry): WorkflowRailStation[] {
  const phases = entry.phases;
  if (!phases || phases.length === 0) return [];
  const overall = runEntryWorkState(entry);
  const currentCount = phases.filter((phase) => phase.state === "current").length;
  return phases.map((phase) => {
    let state: WorkState;
    if (phase.state === "done") state = "done";
    else if (phase.state === "ahead") state = "pending";
    else state = overall;
    return {
      title: phase.title,
      state,
      ...(phase.state === "current" && currentCount > 1 ? { parallel: true } : {}),
    };
  });
}

/** Compact secondary caption for an inline run chip (active parallel phases or run summary). */
export function runEntryCaption(entry: RunEntry): string | undefined {
  if (entry.state !== "finished" && entry.phases && entry.phases.length > 0) {
    const active = entry.phases.filter((phase) => phase.state === "current").map((phase) => phase.title);
    if (active.length > 1) return active.join(" ∥ ");
    if (active.length === 1 && !entry.requests && !entry.manualPause && entry.state === "running") {
      return active[0];
    }
  }
  return runSummary(entry);
}

/** Direct inline preview when the caller already holds a RunEntry (zero extra queries). */
export function RunInlinePreview({
  entry,
  label,
  short = false,
  className,
}: {
  readonly entry: RunEntry;
  readonly label?: string | undefined;
  readonly short?: boolean | undefined;
  readonly className?: string | undefined;
}) {
  const nav = useNavigation();
  const to = target.entity("run", entry.run);
  const href = nav.href ? nav.href(to) : formatTarget(to);
  const state = runEntryWorkState(entry);
  const phases = runEntryRailStations(entry);
  const caption = runEntryCaption(entry);
  return (
    <WorkflowRunLinkChip
      runId={entry.run}
      name={label ?? entry.name}
      state={state}
      phases={phases}
      caption={caption}
      href={href}
      onNavigate={() => nav.navigate(to)}
      short={short}
      className={className}
    />
  );
}
