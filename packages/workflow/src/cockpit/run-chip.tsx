/**
 * Inline run link chip with a live mini workflow rail: registered on the `run` entity kind so
 * references across tasks, sessions, requests, timers, watch lists and the journal all share
 * the same compact workflow preview.
 */

import { useCall, useNavigate, useViewer, type EntityChipProps } from "@niwa-labs/cockpit-sdk";
import { IdChip, WorkflowRunLinkChip, type WorkState, type WorkflowRailStation } from "@niwa-labs/ui-kit";

import { workflowRuns, type RunEntry } from "../actions.ts";
import { catalogueEvents } from "./catalogue-actions.ts";
import { runSummary } from "./run-summary.ts";

/** Overall WorkState of a RunEntry, distinguishing done, failed, stopped, waiting and running. */
export function runEntryWorkState(entry: RunEntry): WorkState {
  if (entry.state === "finished") {
    if (entry.about.startsWith("failed:")) return "failed";
    if (entry.about === "cancelled" || /^superseded\b/.test(entry.about)) return "stopped";
    return "done";
  }
  if (entry.requests > 0 || entry.manualPause || entry.state === "paused") return "waiting";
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
      ...(phase.detail === undefined ? {} : { detail: phase.detail }),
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
  entry: RunEntry;
  label?: string | undefined;
  short?: boolean | undefined;
  className?: string | undefined;
}) {
  const navigate = useNavigate();
  const href = `/runs/${encodeURIComponent(entry.run)}`;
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
      onNavigate={() => navigate(href)}
      short={short}
      className={className}
    />
  );
}

/**
 * Entity chip registered for `run` entities. Shares one deduplicated `workflow.runs` query across
 * the whole page and falls back cleanly to a plain IdChip when the run is not in the list.
 */
export function RunEntityChip({ id, href, navigate, label, short, className }: EntityChipProps) {
  const viewer = useViewer();
  const runs = useCall(
    workflowRuns,
    {},
    { enabled: viewer.can(workflowRuns), refreshOn: catalogueEvents, staleTime: 10_000 },
  );
  const entry = runs.data?.entries.find((item) => item.run === id);
  if (entry === undefined) {
    return (
      <IdChip
        id={id}
        label={label}
        short={short}
        className={className}
        href={href}
        onNavigate={navigate}
      />
    );
  }
  return (
    <WorkflowRunLinkChip
      runId={entry.run}
      name={label ?? entry.name}
      state={runEntryWorkState(entry)}
      phases={runEntryRailStations(entry)}
      caption={runEntryCaption(entry)}
      href={href}
      onNavigate={navigate}
      short={short}
      className={className}
    />
  );
}
