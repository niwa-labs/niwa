import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import {
  ExecutionTrack,
  HorizontalPhaseTrack,
  MiniPhaseTrack,
  TooltipProvider,
  VerticalPhaseSpine,
  WORKFLOW_RAIL_MAX_STATIONS,
  WorkflowRunLinkChip,
  WorkflowRunRail,
  foldWorkflowRail,
  type ExecutionPhase,
  type WorkflowRailStation,
} from "../src/index.ts";

describe("foldWorkflowRail", () => {
  test("returns an implicit rail when no phases are declared", () => {
    expect(foldWorkflowRail([])).toEqual({ stations: [], hidden: 0, implicit: true });
  });

  test("renders all stations up to WORKFLOW_RAIL_MAX_STATIONS without folding", () => {
    const phases: WorkflowRailStation[] = Array.from({ length: WORKFLOW_RAIL_MAX_STATIONS }, (_, i) => ({
      title: `Phase ${String(i + 1)}`,
      state: i < 2 ? "done" : i === 2 ? "running" : "pending",
    }));
    const rail = foldWorkflowRail(phases);
    expect(rail.implicit).toBe(false);
    expect(rail.hidden).toBe(0);
    expect(rail.stations).toHaveLength(6);
    expect(rail.stations.map((s) => s.reached)).toEqual([true, true, true, false, false, false]);
  });

  test("folds >6 stations into a 5-station window centered on the active station with hidden count", () => {
    const phases: WorkflowRailStation[] = [
      { title: "One", state: "done" },
      { title: "Two", state: "done" },
      { title: "Three", state: "done" },
      { title: "Four", state: "done" },
      { title: "Five", state: "running" },
      { title: "Six", state: "pending" },
      { title: "Seven", state: "pending" },
      { title: "Eight", state: "pending" },
      { title: "Nine", state: "pending" },
    ];
    const rail = foldWorkflowRail(phases);
    expect(rail.hidden).toBe(4);
    expect(rail.stations.map((s) => s.title)).toEqual(["Three", "Four", "Five", "Six", "Seven"]);
  });

  test("preserves twin parallel segment flags across window folding", () => {
    const phases: WorkflowRailStation[] = [
      { title: "Prep", state: "done" },
      { title: "Plan", state: "done" },
      { title: "Lint", state: "running" },
      { title: "Test", state: "running" },
      { title: "Build", state: "pending" },
      { title: "Stage", state: "pending" },
      { title: "Ship", state: "pending" },
    ];
    const rail = foldWorkflowRail(phases);
    expect(rail.hidden).toBe(2);
    const testStation = rail.stations.find((s) => s.title === "Test");
    expect(testStation?.twin).toBe(true);
    expect(testStation?.reached).toBe(true);
  });

  test("anchors on the last reached station when all phases are settled", () => {
    const phases: WorkflowRailStation[] = Array.from({ length: 8 }, (_, i) => ({
      title: `S${String(i + 1)}`,
      state: i < 7 ? "done" : "pending",
    }));
    const rail = foldWorkflowRail(phases);
    expect(rail.hidden).toBe(3);
    expect(rail.stations.map((s) => s.title)).toEqual(["S4", "S5", "S6", "S7", "S8"]);
  });
});

describe("WorkflowRunRail & WorkflowRunLinkChip rendering", () => {
  test("renders implicit rail lamp, strong/faint/twin segments, and hidden tail", () => {
    const implicitHtml = renderToStaticMarkup(<WorkflowRunRail phases={[]} state="running" />);
    expect(implicitHtml).toContain('data-implicit="true"');
    expect(implicitHtml).toContain('data-rail-station="running"');

    const phases: WorkflowRailStation[] = [
      { title: "Scan", state: "done" },
      { title: "Analyze", state: "running" },
      { title: "Verify", state: "running" },
      { title: "Apply", state: "pending" },
      { title: "Test", state: "pending" },
      { title: "Publish", state: "pending" },
      { title: "Notify", state: "pending" },
    ];
    const html = renderToStaticMarkup(<WorkflowRunRail phases={phases} state="running" />);
    expect(html).toContain('data-rail-twin="true"');
    expect(html).toContain('data-rail-segment="strong"');
    expect(html).toContain('data-rail-segment="faint"');
    expect(html).toContain("+2");
  });

  test("renders WorkflowRunLinkChip with link, mini rail, name and caption", () => {
    const html = renderToStaticMarkup(
      <WorkflowRunLinkChip
        runId="run-abc123"
        name="Release check"
        state="running"
        phases={[
          { title: "Build", state: "done" },
          { title: "Test", state: "running" },
          { title: "Ship", state: "pending" },
        ]}
        caption="Test"
        href="/runs/run-abc123"
        short
      />,
    );
    expect(html).toContain('data-slot="workflow-run-chip"');
    expect(html).toContain('href="/runs/run-abc123"');
    expect(html).toContain("Release check");
    expect(html).toContain("Test");
    expect(html).toContain('data-slot="workflow-run-rail"');
  });

  test("MiniPhaseTrack connects phases with trace rails", () => {
    const html = renderToStaticMarkup(
      <MiniPhaseTrack
        phases={[
          { title: "Read", state: "done" },
          { title: "Verify", state: "current" },
          { title: "Report", state: "ahead" },
        ]}
      />,
    );
    expect(html).toContain('aria-label="Фазы"');
    expect(html).toContain('data-rail-ink="march"');
    expect(html).toContain('data-rail-ink="faint"');
    expect(html).toContain("Verify");
  });
});

describe("VerticalPhaseSpine & HorizontalPhaseTrack", () => {
  const samplePhases: ExecutionPhase[] = [
    {
      id: "plan",
      title: "Plan",
      state: "done",
      steps: [
        { id: "s1", title: "Inspect repo", kind: "agent", state: "done", start: 1000, end: 2000, boxed: true },
      ],
    },
    {
      id: "verify",
      title: "Verify",
      detail: "Parallel checks",
      state: "running",
      activity: "working",
      steps: [
        { id: "s2", title: "Lint", kind: "action", state: "done", start: 2100, end: 3000 },
        { id: "s3", title: "Tests", kind: "agent", state: "running", activity: "working", start: 2200, boxed: true },
      ],
    },
    {
      id: "ship",
      title: "Ship",
      state: "pending",
      steps: [],
    },
  ];

  test("VerticalPhaseSpine renders vertical rail inks, auto-expands active phase, and shows fractions", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <VerticalPhaseSpine phases={samplePhases} detail />
      </TooltipProvider>,
    );
    expect(html).toContain('data-slot="vertical-phase-spine"');
    expect(html).toContain('data-rail-ink="march"');
    expect(html).toContain('data-rail-ink="faint"');
    expect(html).toContain('data-phase-id="verify" data-phase-state="running" data-phase-open="true"');
    expect(html).toContain('data-phase-id="plan" data-phase-state="done" data-phase-open="false"');
    expect(html).toContain("1/2");
    expect(html).toContain("⑂");
    expect(html).toContain("nw-spine-cluster");
  });

  test("HorizontalPhaseTrack renders trace inks and step fractions", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <HorizontalPhaseTrack phases={samplePhases} />
      </TooltipProvider>,
    );
    expect(html).toContain('class="nw-track nw-track-horizontal"');
    expect(html).toContain('data-rail-ink="march"');
    expect(html).toContain('data-rail-ink="faint"');
    expect(html).toContain("1/2");
  });

  test("ExecutionTrack respects explicit vertical and horizontal orientations", () => {
    const verticalHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ExecutionTrack phases={samplePhases} orientation="vertical" detail />
      </TooltipProvider>,
    );
    expect(verticalHtml).toContain('data-slot="vertical-phase-spine"');

    const horizontalHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ExecutionTrack phases={samplePhases} orientation="horizontal" detail />
      </TooltipProvider>,
    );
    expect(horizontalHtml).toContain('data-orientation="horizontal"');
    expect(horizontalHtml).toContain('aria-label="План фаз"');
  });
});
