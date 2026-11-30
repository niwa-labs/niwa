/**
 * Compact inline workflow run rail: tiny status lamps connected by trace segments, folding around the active
 * station when a workflow declares more than six phases. Shared by run links across tasks, sessions, requests,
 * timers, journal drawers and workflow lists so one run reads identically everywhere.
 */

import type { ComponentProps, MouseEvent } from "react";

import { cn } from "../lib/cn.ts";
import { isPlainClick } from "./id-chip.tsx";
import { WORK_STATE_LABEL, type WorkState } from "./state.tsx";

/** Maximum stations drawn in full before folding to a fixed window around the active station. */
export const WORKFLOW_RAIL_MAX_STATIONS = 6;

/** Stations kept on each side of the anchor station when folded (`±2` -> 5 visible + `+n`). */
const RAIL_FOLD_RADIUS = 2;

export interface WorkflowRailStation {
  title: string;
  state: WorkState;
  /** True when this phase runs alongside the previous phase (renders twin parallel rail lines). */
  parallel?: boolean | undefined;
  detail?: string | undefined;
}

export interface FoldedWorkflowRailStation extends WorkflowRailStation {
  /** Whether control flow has reached this station (strong trace segment entering it). */
  reached: boolean;
  /** Twin parallel rail entering this station: two 1px lines 2px apart. */
  twin?: true | undefined;
}

export interface FoldedWorkflowRail {
  stations: FoldedWorkflowRailStation[];
  /** Number of omitted stations (`+n` tail); 0 when all stations fit. */
  hidden: number;
  /** True when the workflow declares no phases (renders one implicit status lamp). */
  implicit: boolean;
}

function isReached(state: WorkState): boolean {
  return state !== "pending";
}

function isLiveState(state: WorkState): boolean {
  return state === "running" || state === "waiting";
}

/**
 * Fold a workflow's phases into a fixed-width mini rail:
 * - 0 phases -> implicit single lamp.
 * - <= 6 phases -> all stations shown.
 * - > 6 phases -> 5-station window (`±2`) centered on the active station (or latest reached, else first) + `+n`.
 * Parallel flags are computed across the full list before windowing so twin markers survive folding.
 */
export function foldWorkflowRail(
  phases: readonly WorkflowRailStation[],
  maxStations = WORKFLOW_RAIL_MAX_STATIONS,
): FoldedWorkflowRail {
  if (phases.length === 0) {
    return { stations: [], hidden: 0, implicit: true };
  }
  const all: FoldedWorkflowRailStation[] = phases.map((phase, index) => {
    const previous = index > 0 ? phases[index - 1] : undefined;
    const twin =
      index > 0 &&
      (phase.parallel === true || (previous !== undefined && isLiveState(phase.state) && isLiveState(previous.state)));
    return {
      ...phase,
      reached: isReached(phase.state),
      ...(twin ? { twin: true as const } : {}),
    };
  });
  if (all.length <= maxStations) {
    return { stations: all, hidden: 0, implicit: false };
  }
  let anchor = all.findIndex((station) => isLiveState(station.state));
  if (anchor < 0) {
    for (let index = all.length - 1; index >= 0; index -= 1) {
      if (all[index]!.reached) {
        anchor = index;
        break;
      }
    }
  }
  if (anchor < 0) anchor = 0;
  const windowSize = Math.min(maxStations, RAIL_FOLD_RADIUS * 2 + 1);
  let start = Math.max(0, anchor - RAIL_FOLD_RADIUS);
  const end = Math.min(all.length, start + windowSize);
  start = Math.max(0, end - windowSize);
  const stations = all.slice(start, end);
  return { stations, hidden: all.length - stations.length, implicit: false };
}

export interface WorkflowRunRailProps {
  /** Phases of the run in declared order. Empty renders an implicit single status lamp. */
  phases?: readonly WorkflowRailStation[] | undefined;
  /** Overall state of the run (used when `phases` is empty). */
  state?: WorkState | undefined;
  className?: string | undefined;
}

/** Tiny 6px station lamps connected by 6x1px trace segments (strong when reached, twin when parallel). */
export function WorkflowRunRail({ phases = [], state = "running", className }: WorkflowRunRailProps) {
  const rail = foldWorkflowRail(phases);
  if (rail.implicit) {
    return (
      <span
        data-slot="workflow-run-rail"
        data-implicit="true"
        className={cn("nw-rail", className)}
      >
        <span
          aria-hidden="true"
          data-rail-station={state}
          className="nw-rail-lamp"
        />
      </span>
    );
  }
  return (
    <span data-slot="workflow-run-rail" className={cn("nw-rail", className)}>
      {rail.stations.map((station, index) => (
        <span key={`${station.title}:${String(index)}`} className="nw-rail-node">
          {index > 0 ? (
            station.twin === true ? (
              <span
                aria-hidden="true"
                data-rail-segment={station.reached ? "strong" : "faint"}
                data-rail-twin="true"
                className="nw-rail-twin"
              >
                <span className="nw-rail-twin-line" />
                <span className="nw-rail-twin-line" />
              </span>
            ) : (
              <span
                aria-hidden="true"
                data-rail-segment={station.reached ? "strong" : "faint"}
                className="nw-rail-seg"
              />
            )
          ) : null}
          <span
            aria-hidden="true"
            data-rail-station={station.state}
            title={`${station.title} · ${WORK_STATE_LABEL[station.state]}`}
            className="nw-rail-lamp"
          />
        </span>
      ))}
      {rail.hidden > 0 ? (
        <span className="nw-rail-more" data-rail-hidden={String(rail.hidden)}>
          +{rail.hidden}
        </span>
      ) : null}
    </span>
  );
}

/** Tiny crisp workflow graph glyph (12x12) used in inline run links. */
function WorkflowGlyph() {
  return (
    <svg
      aria-hidden="true"
      className="nw-run-chip-icon"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="2" y="2.5" width="4" height="4" rx="1" />
      <rect x="10" y="9.5" width="4" height="4" rx="1" />
      <path d="M6 4.5h2.5A1.5 1.5 0 0 1 10 6v3.5" />
    </svg>
  );
}

export type WorkflowRunLinkChipProps = Omit<ComponentProps<"span">, "children" | "onClick"> & {
  /** Run identifier (shown in tooltip and fallback text). */
  runId: string;
  /** Human-readable workflow/run name. */
  name: string;
  /** Overall run state. */
  state: WorkState;
  /** Phases of the run for the inline mini rail. */
  phases?: readonly WorkflowRailStation[] | undefined;
  /** Secondary short caption (current phase name or settled status). */
  caption?: string | undefined;
  /** Multi-line native tooltip override. */
  tooltip?: string | undefined;
  /** Link target for the run page. */
  href?: string | undefined;
  /** Called on plain left click to navigate inside the SPA. */
  onNavigate?: ((event: MouseEvent<HTMLAnchorElement>) => void) | undefined;
  /** Compact density for dense lists (tasks, sessions, requests, timers). */
  short?: boolean | undefined;
};

/**
 * Super-compact inline workflow chip: glyph + mini rail + name + active phase/status.
 * Drops cleanly into any link slot (task lists, session lists, request cards, timers, journal).
 */
export function WorkflowRunLinkChip({
  runId,
  name,
  state,
  phases = [],
  caption,
  tooltip,
  href,
  onNavigate,
  short = false,
  className,
  ...props
}: WorkflowRunLinkChipProps) {
  const showCaption = caption !== undefined && caption !== "" && caption !== name;
  const computedTooltip =
    tooltip ??
    [
      `${name} · ${WORK_STATE_LABEL[state]}`,
      showCaption ? caption : undefined,
      phases.length > 0 ? phases.map((phase) => `${phase.title} (${WORK_STATE_LABEL[phase.state]})`).join(" → ") : undefined,
      runId,
    ]
      .filter(Boolean)
      .join("\n");

  const inner = (
    <>
      <WorkflowGlyph />
      <WorkflowRunRail phases={phases} state={state} />
      <span className="nw-run-chip-name">{name}</span>
      {showCaption ? <span className="nw-run-chip-caption">· {caption}</span> : null}
    </>
  );

  return (
    <span
      data-slot="workflow-run-chip"
      data-run-id={runId}
      data-state={state}
      data-short={short ? "true" : undefined}
      title={computedTooltip}
      className={cn("nw-run-chip", short && "nw-run-chip-short", className)}
      {...props}
    >
      {href === undefined ? (
        <span className="nw-run-chip-body" aria-label={`${name} · ${WORK_STATE_LABEL[state]}`}>
          {inner}
        </span>
      ) : (
        <a
          href={href}
          aria-label={`${name} · ${WORK_STATE_LABEL[state]}`}
          className="nw-run-chip-body nw-run-chip-link"
          onClick={(event) => {
            if (onNavigate !== undefined && isPlainClick(event)) {
              event.preventDefault();
              onNavigate(event);
            }
          }}
        >
          {inner}
        </a>
      )}
    </span>
  );
}
