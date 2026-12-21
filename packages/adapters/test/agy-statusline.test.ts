// Tests for Antigravity CLI status line rendering and progress-first single-line format.

import { describe, expect, test } from "bun:test";

import type { GlanceDoc, Item, ProgressSummary } from "@niwa-labs/surface/contract";

import {
  displayWidth,
  formatGlanceSingleLine,
  parseAgyStatuslineStdin,
  renderAgyStatusline,
  renderAgyStatuslineMultiline,
  runWrappedStatuslineCommand,
  truncateToWidth,
} from "../src/lite.ts";

const BASE_TIME = 1_700_000_000_000;

function boundedProgress(done = 4, total = 6): ProgressSummary {
  return {
    unit: "rounds",
    criticalSteps: 6,
    totalWork: 16,
    parallelism: 2,
    done,
    total,
    tree: [],
  };
}

function missionItem(
  missionId: string,
  label: string,
  progress: ProgressSummary | undefined,
  workers?: number,
): Item {
  return {
    id: `mission/${missionId}`,
    subject: { kind: "mission", id: missionId },
    severity: "act",
    short: label,
    title: label,
    origin: "system",
    measures:
      workers === undefined
        ? []
        : [{ kind: "count", value: workers, label: "activeWorkers" }],
    open: { type: "entity", ref: { kind: "mission", id: missionId } },
    commands: [],
    ...(progress === undefined ? {} : { progress }),
  };
}

function unboundedProgress(
  rounds: number,
  options: {
    readonly estimatedRounds?: number;
    readonly estimatedCalls?: number;
    readonly toolCalls?: number;
    readonly fraction?: number;
  } = {},
): ProgressSummary {
  return {
    unit: "rounds",
    criticalSteps: rounds,
    totalWork: rounds,
    parallelism: 1,
    ...(options.toolCalls === undefined ? {} : { toolCalls: options.toolCalls }),
    ...(options.estimatedCalls === undefined ? {} : { estimatedCalls: options.estimatedCalls }),
    ...(options.estimatedRounds === undefined ? {} : { estimatedRounds: options.estimatedRounds }),
    ...(options.fraction === undefined ? {} : { fraction: options.fraction }),
    tree: [
      {
        id: "node-root",
        title: "Session",
        state: "active",
        ...(rounds > 0 ? { rounds } : {}),
        ...(options.toolCalls === undefined ? {} : { toolCalls: options.toolCalls }),
      },
    ],
  };
}

function sessionItem(
  sessionId: string,
  title: string,
  progress: ProgressSummary,
  extra: Partial<Item> = {},
): Item {
  return {
    id: `session/${sessionId}`,
    subject: { kind: "session", id: sessionId },
    severity: "notice",
    short: "claude",
    title,
    origin: "agent",
    measures: [],
    open: { type: "entity", ref: { kind: "session", id: sessionId } },
    commands: [],
    slice: "sessions.running",
    progress,
    ...extra,
  };
}

function runItem(
  runId: string,
  title: string,
  progress: ProgressSummary,
  extra: Partial<Item> = {},
): Item {
  return {
    id: `workflow-run/${runId}`,
    subject: { kind: "run", id: runId },
    severity: "notice",
    short: "Запуск",
    title,
    origin: "system",
    measures: [],
    open: { type: "entity", ref: { kind: "run", id: runId } },
    commands: [],
    slice: "workflows.runs",
    progress,
    ...extra,
  };
}

function makeDoc(items: readonly Item[], overrides: Partial<GlanceDoc> = {}): GlanceDoc {
  return {
    view: "progress",
    audience: "owner",
    scope: { kind: "global" },
    asOf: BASE_TIME,
    sections: [
      {
        id: "active",
        title: "Active execution",
        status: "fresh",
        observedAt: BASE_TIME,
        total: items.length,
        items,
      },
    ],
    ...overrides,
  };
}

describe("formatGlanceSingleLine progress priority", () => {
  test("keeps item.progress visible when measures[0] is activeWorkers and includes workers", () => {
    const doc = makeDoc([missionItem("m-1", "repo", boundedProgress(4, 6), 2)]);
    const line = formatGlanceSingleLine(doc, { format: "plain", width: 120, now: BASE_TIME });
    expect(line).toContain("repo");
    expect(line).toContain("[████░░] 4/6");
    expect(line).toContain("2w");
    expect(line).not.toContain("activeWorkers");
  });

  test("drops the worker suffix before hiding the bounded bar in narrow widths", () => {
    const doc = makeDoc([missionItem("m-1", "repo", boundedProgress(4, 6), 2)]);
    // Width 26 fits the parenthesized bar without the worker suffix, but not both.
    const line = formatGlanceSingleLine(doc, { format: "plain", width: 26, now: BASE_TIME });
    expect(line).toContain("4/6");
    expect(line).not.toContain("2w");
    expect(displayWidth(line)).toBeLessThanOrEqual(26);
  });
});

describe("renderAgyStatusline", () => {
  test("renders bounded mission progress with label, bar, counts, and workers within 78 columns", () => {
    const doc = makeDoc([missionItem("m-1", "repo", boundedProgress(4, 6), 2)]);
    const line = renderAgyStatusline(doc);
    expect(line).toBe("repo [████░░] 4/6 · 2w");
    expect(displayWidth(line)).toBeLessThanOrEqual(78);
  });

  test("supports ASCII bars, SGR color terminated with reset, and width bounds", () => {
    const doc = makeDoc([missionItem("m-1", "repo", boundedProgress(4, 6), 2)]);
    expect(renderAgyStatusline(doc, { ascii: true })).toBe("repo [####--] 4/6 · 2w");

    const colored = renderAgyStatusline(doc, { color: true });
    expect(colored).toContain("\x1b[");
    expect(colored.endsWith("\x1b[0m")).toBe(true);
    expect(colored).not.toContain("\x1b]");
    const withoutSgr = colored.replace(/\x1b\[[0-9;]*m/g, "");
    expect(withoutSgr).not.toContain("\x1b");
    expect(withoutSgr).toBe("repo [████░░] 4/6 · 2w");

    const longDoc = makeDoc([missionItem("m-1", "very-long-project-label-".repeat(12), boundedProgress(4, 6), 2)]);
    expect(displayWidth(renderAgyStatusline(longDoc))).toBeLessThanOrEqual(78);
    expect(displayWidth(renderAgyStatusline(longDoc, { width: 24 }))).toBeLessThanOrEqual(24);
    for (const tiny of [1, 2, 3, 5, 8]) {
      expect(displayWidth(renderAgyStatusline(doc, { width: tiny }))).toBeLessThanOrEqual(tiny);
    }
  });

  test("renders all active progress activities uniformly with a +N badge and focus/mission filters", () => {
    const doc = makeDoc([
      missionItem("m-1", "api", boundedProgress(1, 4), 1),
      missionItem("m-2", "web", boundedProgress(2, 5), 3),
      missionItem("m-3", "cli", boundedProgress(3, 6), 1),
    ]);
    const line = renderAgyStatusline(doc);
    expect(line).toContain("api [██░░░░] 1/4 · 1w");
    expect(line).toContain("+2");
    expect(line).not.toContain("web");

    const filtered = renderAgyStatusline(doc, { mission: "m-2" });
    expect(filtered).toContain("web [██░░░░] 2/5 · 3w");
    expect(filtered).not.toContain("+");
    expect(renderAgyStatusline(doc, { mission: "m-missing" })).toBe("");
  });

  test("renders workflow or dev runs with progress and hides when nothing is active", () => {
    const runItem: Item = {
      id: "run-1",
      subject: { kind: "run", id: "run-1" },
      severity: "notice",
      short: "build",
      title: "Build pipeline",
      origin: "system",
      measures: [],
      open: { type: "view", id: "progress" },
      commands: [],
      progress: boundedProgress(3, 6),
    };
    expect(renderAgyStatusline(makeDoc([runItem]))).toBe("Build pipeline [███░░░] 3/6");

    const both = makeDoc([runItem, missionItem("m-1", "repo", boundedProgress(4, 6), 2)]);
    expect(renderAgyStatusline(both)).toBe("Build pipeline [███░░░] 3/6 +1");

    expect(renderAgyStatusline(null)).toBe("");
    expect(renderAgyStatusline(makeDoc([]))).toBe("");
    const idleDoc = makeDoc([
      {
        ...runItem,
        progress: undefined,
      },
    ]);
    expect(renderAgyStatusline(idleDoc)).toBe("");
  });

  test("skips unavailable sections and renders standalone sessions and dev runs", () => {
    const unavailableDoc: GlanceDoc = {
      ...makeDoc([]),
      sections: [
        {
          id: "down",
          status: "unavailable",
          error: "provider timeout",
          total: null,
          items: [missionItem("m-down", "down", boundedProgress(1, 2), 1)],
        },
        {
          id: "active",
          status: "fresh",
          total: 1,
          items: [missionItem("m-1", "repo", boundedProgress(4, 6), 2)],
        },
      ],
    };
    expect(renderAgyStatusline(unavailableDoc)).toBe("repo [████░░] 4/6 · 2w");

    const onlyUnavailableDoc: GlanceDoc = {
      ...makeDoc([]),
      sections: [
        {
          id: "down",
          status: "unavailable",
          total: null,
          items: [missionItem("m-down", "down", boundedProgress(1, 2), 1)],
        },
      ],
    };
    expect(renderAgyStatusline(onlyUnavailableDoc)).toBe("");

    const sessionItem: Item = {
      id: "session/s-1",
      subject: { kind: "session", id: "s-1" },
      severity: "notice",
      short: "session",
      title: "Session work",
      origin: "agent",
      measures: [],
      open: { type: "view", id: "progress" },
      commands: [],
      progress: boundedProgress(1, 2),
    };
    expect(renderAgyStatusline(makeDoc([sessionItem]))).toBe("Session work [███░░░] 1/2");

    const devRunItem: Item = {
      ...sessionItem,
      id: "dev-run/1",
      subject: { kind: "pstackRun", id: "d-1" },
      slice: "pstack.runs",
      short: "dev",
      title: "Dev run",
    };
    expect(renderAgyStatusline(makeDoc([devRunItem]))).toBe("Dev run [███░░░] 1/2");
  });

  test("uses mission ids as label fallback and never renders private tree details", () => {
    const privateProgress: ProgressSummary = {
      ...boundedProgress(4, 6),
      bottleneck: { id: "bn", title: "/secret/private/plan.ts", owner: "private-worker" },
      tree: [
        {
          id: "node-1",
          title: "/secret/private/plan.ts",
          state: "active",
          activeTool: "edit_file /secret/private/plan.ts",
          owner: "private-worker",
        },
      ],
    };
    const doc = makeDoc([
      {
        ...missionItem("m_42", "", privateProgress, 2),
        title: "",
      },
    ]);
    const line = renderAgyStatusline(doc);
    expect(line).toContain("m_42");
    expect(line).toContain("[████░░] 4/6");
    expect(line).not.toContain("/secret");
    expect(line).not.toContain("private-worker");
    expect(line).not.toContain("edit_file");
  });

  test("prefers real titles over generic status words and falls back from raw id titles", () => {
    const waiting = runItem("run-1", "Deploy service", boundedProgress(2, 4), { short: "Ожидание" });
    expect(renderAgyStatusline(makeDoc([waiting]))).toBe("Deploy service [███░░░] 2/4");

    const rawTitle = runItem("run-raw", "run-raw", boundedProgress(2, 4), { short: "Build steps" });
    expect(renderAgyStatusline(makeDoc([rawTitle]))).toBe("Build steps [███░░░] 2/4");

    const mission = { ...missionItem("m_77", "Real mission", boundedProgress(3, 6)), short: "mission · 2 акт." };
    const line = renderAgyStatusline(makeDoc([mission]));
    expect(line).toContain("Real mission [███░░░] 3/6");
    expect(line).not.toContain("акт.");
  });

  test("renders unbounded estimates, round counters, fraction bars, and worker counts for sessions", () => {
    const estimated = sessionItem("s-est", "Fix renderer", unboundedProgress(14, { estimatedRounds: 20 }));
    expect(renderAgyStatusline(makeDoc([estimated]))).toBe("Fix renderer ~14/20r");

    const roundsOnly = sessionItem("s-r", "Fix renderer", unboundedProgress(14));
    expect(renderAgyStatusline(makeDoc([roundsOnly]))).toBe("Fix renderer 14r");

    const callEstimate = sessionItem("s-calls", "Fix renderer", unboundedProgress(0, { toolCalls: 18, estimatedCalls: 14 }));
    expect(renderAgyStatusline(makeDoc([callEstimate]))).toBe("Fix renderer 18/~14c");

    const fraction = sessionItem("s-frac", "Half way", unboundedProgress(0, { fraction: 0.5 }));
    const fractionLine = renderAgyStatusline(makeDoc([fraction]));
    expect(fractionLine).toContain("Half way [");
    expect(fractionLine).toContain("50%");

    const withWorkers: Item = {
      ...sessionItem("s-w", "Parallel work", unboundedProgress(10, { estimatedRounds: 10 })),
      measures: [{ kind: "count", value: 3, label: "activeWorkers" }],
    };
    expect(renderAgyStatusline(makeDoc([withWorkers]))).toBe("Parallel work ~10/10r · 3w");
  });

  test("suppresses supervisor runs, child runs, owned/worker sessions, and duplicate session rows", () => {
    const supervisor = runItem("run-sup", "Swarm m_abc123", boundedProgress(1, 4));
    const mission: Item = {
      ...missionItem("m_abc123", "Ship feature", boundedProgress(2, 4), 2),
      run: "run-sup",
      related: [{ kind: "run", id: "run-sup" }],
    };
    expect(renderAgyStatusline(makeDoc([supervisor, mission]))).toBe("Ship feature [███░░░] 2/4 · 2w");

    const parentRun = runItem("run-parent", "Parent flow", boundedProgress(3, 6));
    const childRun = runItem("run-child", "Child flow", boundedProgress(1, 2), {
      related: [{ kind: "run", id: "run-parent" }],
    });
    expect(renderAgyStatusline(makeDoc([childRun, parentRun]))).toBe("Parent flow [███░░░] 3/6");

    const owningMission: Item = {
      ...missionItem("m-owner", "Mission owning", boundedProgress(4, 6), 1),
      progress: {
        ...boundedProgress(4, 6),
        tree: [{ id: "step-1", title: "Step", state: "active", owner: "s-owned", rounds: 2 }],
      },
    };
    const ownedSession = sessionItem("s-owned", "Owned session", boundedProgress(1, 2));
    expect(renderAgyStatusline(makeDoc([ownedSession, owningMission]))).toBe("Mission owning [████░░] 4/6 · 1w");

    const parentSession = sessionItem("s-parent", "Parent session", {
      ...boundedProgress(1, 2),
      tree: [
        {
          id: "s-parent",
          title: "Parent session",
          state: "active",
          children: [{ id: "s-child", title: "Child session", state: "active", rounds: 2 }],
        },
      ],
    });
    const childSession = sessionItem("s-child", "Child session", boundedProgress(1, 2));
    expect(renderAgyStatusline(makeDoc([childSession, parentSession]))).toBe("Parent session [███░░░] 1/2");

    const activeRun = runItem("run-active", "Active run", boundedProgress(2, 4));
    const linkedSession = sessionItem("s-linked", "Linked session", boundedProgress(1, 2), { run: "run-active" });
    expect(renderAgyStatusline(makeDoc([linkedSession, activeRun]))).toBe("Active run [███░░░] 2/4");

    const running = sessionItem("s-dup", "Running session", boundedProgress(2, 4));
    const treeRow = sessionItem("s-dup", "Tree session", boundedProgress(2, 4), {
      id: "session-tree/s-dup",
      slice: "sessions.tree",
    });
    expect(renderAgyStatusline(makeDoc([treeRow, running]))).toBe("Running session [███░░░] 2/4");
  });

  test("collapses only linked inner missions and dev.start runs while keeping unrelated same-root work", () => {
    const devStart = runItem("run-dev", "dev.start", {
      unit: "steps",
      criticalSteps: 4,
      totalWork: 4,
      parallelism: 1,
      done: 1,
      total: 4,
      tree: [
        { id: "phase:route", title: "Route", state: "done" },
        { id: "phase:execute", title: "Execute", state: "waiting" },
        { id: "phase:verify", title: "Verify", state: "waiting" },
        { id: "phase:deliver", title: "Deliver", state: "waiting" },
      ],
    }, { root: "r-root" });
    const linkedMission: Item = {
      ...missionItem("m-inner", "Inner mission", boundedProgress(2, 4), 2),
      root: "r-root",
      related: [{ kind: "run", id: "run-sup" }],
    };
    const hiddenSupervisor = runItem("run-sup", "Background", boundedProgress(1, 4), {
      root: "r-root",
      related: [{ kind: "run", id: "run-dev" }],
    });
    expect(renderAgyStatusline(makeDoc([linkedMission, hiddenSupervisor, devStart]))).toBe("dev.start [██░░░░] 1/4");

    const unlinkedA: Item = { ...missionItem("m-a", "Mission A", boundedProgress(1, 4), 1), root: "r-root" };
    const unlinkedB: Item = { ...missionItem("m-b", "Mission B", boundedProgress(2, 4), 1), root: "r-root" };
    const withTwoMissions = renderAgyStatusline(makeDoc([unlinkedA, unlinkedB, devStart]));
    expect(withTwoMissions).toContain("Mission A");
    expect(withTwoMissions).toContain("+2");

    const unrelatedWorkflow = runItem("run-other", "Other workflow", boundedProgress(1, 4), { root: "r-root" });
    const sameRootMission: Item = { ...missionItem("m-3", "Same root mission", boundedProgress(2, 4), 1), root: "r-root" };
    const both = renderAgyStatusline(makeDoc([sameRootMission, unrelatedWorkflow]));
    expect(both).toContain("Same root mission");
    expect(both).toContain("+1");
  });

  test("focus selects suppressed sessions and nested workflow step ids directly", () => {
    const owningMission: Item = {
      ...missionItem("m-owner", "Mission owning", boundedProgress(4, 6), 1),
      progress: {
        ...boundedProgress(4, 6),
        tree: [
          {
            id: "phase:execute",
            title: "Execute",
            state: "active",
            children: [{ id: "step-1", title: "Write tests", state: "active", rounds: 3, toolCalls: 5 }],
          },
        ],
      },
    };
    const ownedSession = sessionItem("s-owned", "Owned session", boundedProgress(1, 2));
    expect(renderAgyStatusline(makeDoc([ownedSession, owningMission]), { focus: "s-owned" })).toBe(
      "Owned session [███░░░] 1/2",
    );
    expect(renderAgyStatusline(makeDoc([ownedSession, owningMission]), { focus: "step-1" })).toBe("Write tests 3r");
    expect(renderAgyStatusline(makeDoc([ownedSession, owningMission]), { focus: "missing" })).toBe("");
  });

  test("suppresses background system sessions unless explicitly focused while preserving interactive, owner, and run sessions", () => {
    const interactive = sessionItem("s-user", "Interactive session", boundedProgress(2, 4));
    const owner = sessionItem("s-owner", "Owner session", boundedProgress(2, 4), { origin: "agent" });
    const background = sessionItem("s-bg", "Background worker", boundedProgress(1, 2), { origin: "system" });
    const runLinked = sessionItem("s-run", "Run session", boundedProgress(3, 6), {
      origin: "system",
      run: "run-1",
    });
    const mcpAlert: Item = {
      id: "session-mcp/s-user",
      subject: { kind: "session", id: "s-user" },
      severity: "notice",
      short: "MCP: auth",
      title: "MCP failure",
      origin: "system",
      measures: [{ kind: "count", value: 1 }],
      open: { type: "entity", ref: { kind: "session", id: "s-user" } },
      commands: [],
      slice: "sessions.mcp",
    };

    expect(renderAgyStatusline(makeDoc([background, interactive]))).toBe("Interactive session [███░░░] 2/4");
    expect(renderAgyStatusline(makeDoc([owner]))).toBe("Owner session [███░░░] 2/4");
    expect(renderAgyStatusline(makeDoc([background]))).toBe("");
    expect(renderAgyStatusline(makeDoc([background]), { focus: "s-bg" })).toBe(
      "Background worker [███░░░] 1/2",
    );
    expect(renderAgyStatusline(makeDoc([runLinked]))).toBe("Run session [███░░░] 3/6");

    const single = formatGlanceSingleLine(makeDoc([background, mcpAlert]), { format: "plain", now: BASE_TIME });
    expect(single).not.toContain("Background worker");
    expect(single).toContain("MCP: auth");
    expect(
      formatGlanceSingleLine(makeDoc([background]), { format: "plain", now: BASE_TIME, focus: "s-bg" }),
    ).toContain("Background worker");
  });

  test("keeps multiline counts stable for background sessions and reveals them only via focus", () => {
    const missionA = missionItem("m-a", "Mission A", boundedProgress(1, 4), 1);
    const missionB = missionItem("m-b", "Mission B", boundedProgress(2, 4), 2);
    const baseline = renderAgyStatuslineMultiline(makeDoc([missionA, missionB]));
    expect(baseline[0]).toContain("⚡ 2 ");
    expect(baseline).toHaveLength(3);

    const backgroundBusy = sessionItem("s-bg", "Background worker", unboundedProgress(9, { toolCalls: 12 }), {
      origin: "system",
      root: "/work/project",
    });
    const backgroundChanged = sessionItem("s-bg", "Background worker", unboundedProgress(3, { toolCalls: 4 }), {
      origin: "system",
      root: "/work/project",
    });
    expect(renderAgyStatuslineMultiline(makeDoc([missionA, missionB, backgroundBusy]))).toEqual(baseline);
    expect(renderAgyStatuslineMultiline(makeDoc([missionA, missionB, backgroundChanged]))).toEqual(baseline);

    // Implicit stdin ids and cwd pinning must not reveal or pin background sessions.
    const withImplicitHints = renderAgyStatuslineMultiline(makeDoc([missionA, missionB, backgroundBusy]), {
      currentSessionId: "s-bg",
      currentCwd: "/work/project",
      stdin: { valid: true, conversationId: "s-bg", sessionId: "s-bg", cwd: "/work/project" },
    });
    expect(withImplicitHints).toEqual(baseline);
    expect(withImplicitHints.join("\n")).not.toContain("Session ");

    const focused = renderAgyStatuslineMultiline(makeDoc([missionA, missionB, backgroundBusy]), {
      focus: "s-bg",
      currentSessionId: "s-bg",
      currentCwd: "/work/project",
    });
    expect(focused).toHaveLength(1);
    expect(focused[0]).toContain("Background worker");
    expect(focused[0]).not.toContain("Session ");
  });

  test("sanitizes hostile labels and stays width bounded", () => {
    const hostile = "bad\u001b[31mred\u202Ename\nnext 中文";
    const item: Item = {
      ...missionItem("m-hostile", hostile, boundedProgress(4, 6), 2),
      title: hostile,
      short: hostile,
    };
    const line = renderAgyStatusline(makeDoc([item]));
    expect(line).not.toContain("\u001b");
    expect(line).not.toContain("\u202E");
    expect(line).not.toContain("\n");
    expect(displayWidth(line)).toBeLessThanOrEqual(78);

    const narrow = renderAgyStatusline(makeDoc([item]), { width: 12 });
    expect(displayWidth(narrow)).toBeLessThanOrEqual(12);
    expect(narrow).not.toContain("\u001b");
  });

  test("collapses missions explicitly linked from a run in both directions", () => {
    const mission: Item = missionItem("m_1", "Linked mission", boundedProgress(2, 4), 2);
    const run = runItem("run-a00001", "dev.start", boundedProgress(1, 4), {
      related: [{ kind: "mission", id: "m_1" }],
    });
    const line = renderAgyStatusline(makeDoc([run, mission]));
    expect(line).toContain("dev.start");
    expect(line).not.toContain("Linked mission");
    expect(line).not.toContain("+");
  });

  test("ranks exact focus matches first, deduplicates to one row, and filters inactive items", () => {
    const worker = sessionItem("s-worker", "Worker", boundedProgress(2, 4), { run: "run-a00001" });
    const parentRun = runItem("run-a00001", "Parent run", boundedProgress(4, 6));
    expect(renderAgyStatusline(makeDoc([worker, parentRun]), { focus: "run-a00001" })).toBe("Parent run [████░░] 4/6");

    const idleSession = sessionItem("s-idle", "Idle session", boundedProgress(1, 2), { severity: "quiet" });
    expect(renderAgyStatusline(makeDoc([idleSession]), { focus: "s-idle" })).toBe("");
    expect(renderAgyStatusline(makeDoc([idleSession]))).toBe("");

    const failedRun = runItem("run-fa11ed", "Failed deploy", {
      ...boundedProgress(2, 4),
      tree: [{ id: "step-1", title: "Step", state: "failed" }],
    }, {
      severity: "act",
      short: "Ошибка",
      commands: ["workflow.revise", "workflow.resume"],
    });
    expect(renderAgyStatusline(makeDoc([failedRun]))).toBe("");
    expect(renderAgyStatusline(makeDoc([failedRun]), { focus: "run-fa11ed" })).toBe("");
    expect(renderAgyStatusline(makeDoc([failedRun]), { focus: "step-1" })).toBe("");
  });

  test("retains session ownership from suppressed child workflows", () => {
    const parentRun = runItem("run-parent", "Parent flow", boundedProgress(3, 6));
    const childRun = runItem("run-child", "Child flow", {
      ...boundedProgress(2, 4),
      tree: [{ id: "step-child", title: "Child step", state: "active", owner: "s-born", rounds: 2 }],
    }, {
      related: [{ kind: "run", id: "run-parent" }],
    });
    const ownedSession = sessionItem("s-born", "Child worker", boundedProgress(1, 2));
    expect(renderAgyStatusline(makeDoc([ownedSession, childRun, parentRun]))).toBe("Parent flow [███░░░] 3/6");
  });

  test("budgets long labels to preserve progress bars and keeps shell escapes intact", () => {
    const longTitle = "Very long deployment title ".repeat(6);
    const longItem = runItem("run-long", longTitle, boundedProgress(2, 4));
    const plain = formatGlanceSingleLine(makeDoc([longItem]), { format: "plain", width: 45, now: BASE_TIME });
    expect(plain).toContain("2/4");
    expect(plain).toContain("[");
    expect(displayWidth(plain)).toBeLessThanOrEqual(45);

    const tmuxTitle = "#(evil) ".repeat(20);
    const tmuxItem = runItem("run-tmux", tmuxTitle, boundedProgress(2, 4));
    const tmux = formatGlanceSingleLine(makeDoc([tmuxItem]), { format: "tmux", width: 45, now: BASE_TIME });
    expect(tmux).toContain("2/4");
    expect(displayWidth(tmux)).toBeLessThanOrEqual(45);
    expect(tmux).not.toMatch(/(^|[^#])#\(/);

    const zshTitle = "`$(id)` ".repeat(20);
    const zshItem = runItem("run-zsh", zshTitle, boundedProgress(2, 4));
    const zsh = formatGlanceSingleLine(makeDoc([zshItem]), { format: "zsh", width: 45, now: BASE_TIME });
    expect(zsh).toContain("2/4");
    expect(displayWidth(zsh)).toBeLessThanOrEqual(45);
    expect(zsh).not.toMatch(/(^|[^\\])\$\(/);
  });

  test("keeps failed and urgent nested progress rows visible in generic tmux output", () => {
    const failedRun = runItem("run-fa11ed", "Failed deploy", {
      ...boundedProgress(2, 4),
      tree: [{ id: "step-1", title: "Step", state: "failed" }],
    }, {
      severity: "act",
      short: "Ошибка",
      commands: ["workflow.revise", "workflow.resume"],
    });
    const failedLine = formatGlanceSingleLine(makeDoc([failedRun]), { format: "tmux", now: BASE_TIME });
    expect(failedLine).toContain("Failed deploy");
    expect(failedLine).not.toContain("niwa: quiet");
    expect(failedLine).toContain("2/4");

    const parentRun = runItem("run-parent", "Parent flow", boundedProgress(3, 6));
    const urgentChild = runItem("run-child", "Urgent child", boundedProgress(1, 4), {
      severity: "urgent",
      related: [{ kind: "run", id: "run-parent" }],
    });
    const urgentLine = formatGlanceSingleLine(makeDoc([parentRun, urgentChild]), { format: "tmux", now: BASE_TIME });
    expect(urgentLine).toContain("Parent flow");
    expect(urgentLine).toContain("Urgent child");
  });

  test("uses harness short fallback for redacted session placeholders in generic lines", () => {
    const redacted = sessionItem("s-abc123", "Сессия s-abc123", boundedProgress(2, 4), { severity: "info" });
    const tmux = formatGlanceSingleLine(makeDoc([redacted]), { format: "tmux", now: BASE_TIME });
    expect(tmux).toContain("claude");
    expect(tmux).not.toContain("Сессия");
  });

  test("keeps a mission visible when its linking supervisor run is suppressed", () => {
    const supervisor = runItem("run-sup", "swarm m_1", boundedProgress(1, 4), {
      related: [{ kind: "mission", id: "m_1" }],
    });
    const mission = missionItem("m_1", "Linked mission", boundedProgress(2, 4), 1);
    const line = renderAgyStatusline(makeDoc([supervisor, mission]));
    expect(line).toContain("Linked mission");
    expect(line).not.toContain("swarm m_1");
    expect(line).not.toContain("+");
  });

  test("requires strict dev.start phase names for same-root collapse", () => {
    const decoy = runItem("run-decoy", "Pipeline run", {
      unit: "steps",
      criticalSteps: 4,
      totalWork: 4,
      parallelism: 1,
      done: 1,
      total: 4,
      tree: [
        { id: "phase:1", title: "Router", state: "waiting" },
        { id: "phase:2", title: "Executed", state: "waiting" },
        { id: "phase:3", title: "Verified", state: "waiting" },
        { id: "phase:4", title: "Delivered", state: "waiting" },
      ],
    }, { root: "r-same" });
    const mission: Item = { ...missionItem("m-same", "Same root mission", boundedProgress(2, 4), 1), root: "r-same" };
    const line = renderAgyStatusline(makeDoc([mission, decoy]));
    expect(line).toContain("Same root mission");
    expect(line).toContain("+1");
  });

  test("suppresses active session-tree children when the parent session row is present", () => {
    const parent = sessionItem("s-parent", "Parent session", boundedProgress(2, 4));
    const childTree = sessionItem("s-child", "Parent session → s-child", boundedProgress(1, 2), {
      id: "session-tree/s-child",
      slice: "sessions.tree",
      progress: {
        ...boundedProgress(1, 2),
        tree: [
          {
            id: "s-parent",
            title: "Parent session",
            state: "active",
            children: [{ id: "s-child", title: "Child", state: "active", rounds: 1 }],
          },
        ],
      },
    });
    expect(renderAgyStatusline(makeDoc([childTree, parent]))).toBe("Parent session [███░░░] 2/4");
  });

});

describe("parseAgyStatuslineStdin", () => {
  test("extracts validated conversation/session/cwd/width hints from camel, snake, and workspace fields", () => {
    expect(
      parseAgyStatuslineStdin(
        JSON.stringify({
          conversationId: "conv-1",
          sessionId: "s-1",
          cwd: "/work/repo",
          terminal_width: 120.9,
        }),
      ),
    ).toEqual({
      valid: true,
      conversationId: "conv-1",
      sessionId: "s-1",
      cwd: "/work/repo",
      terminalWidth: 120,
    });

    expect(
      parseAgyStatuslineStdin(
        JSON.stringify({
          conversation_id: "conv-2",
          session_id: "s-2",
          workspace: { current_dir: "/work/other" },
          terminalWidth: 9999,
        }),
      ),
    ).toEqual({
      valid: true,
      conversationId: "conv-2",
      sessionId: "s-2",
      cwd: "/work/other",
      terminalWidth: 400,
    });
  });

  test("never throws and rejects empty, malformed, or unsafe hint values", () => {
    expect(parseAgyStatuslineStdin("")).toEqual({ valid: false });
    expect(parseAgyStatuslineStdin("not json")).toEqual({ valid: false });
    expect(parseAgyStatuslineStdin("[]")).toEqual({ valid: false });
    expect(
      parseAgyStatuslineStdin(
        JSON.stringify({
          conversationId: "bad\u202eid",
          sessionId: "has space",
          cwd: "/tmp/\u001b[31mbad",
          terminal_width: -5,
        }),
      ),
    ).toEqual({ valid: true });
  });
});

describe("renderAgyStatusline live tool-call progress", () => {
  test("shows a Braille tool bar and live call count instead of a dead bounded 0/6 bar", () => {
    const active: ProgressSummary = {
      ...boundedProgress(0, 6),
      toolCalls: 12,
      estimatedCalls: 20,
    };
    const doc = makeDoc([missionItem("m-live", "Deploy service", active, 2)]);
    const line = renderAgyStatusline(doc);
    expect(line).toContain("Deploy service");
    expect(line).toContain("12c");
    expect(line).toContain("0/6");
    expect(line).toContain("⣿");
    expect(line).not.toContain("[░░░░░░]");
    expect(displayWidth(line)).toBeLessThanOrEqual(78);

    const ascii = renderAgyStatusline(doc, { ascii: true });
    expect(ascii).toContain("12c");
    expect(ascii).not.toMatch(/[⣀⣄⣤⣦⣶⣷⣿⢸]/);
    expect(ascii).toContain("#");
  });
});

function swarmProgress(): ProgressSummary {
  return {
    unit: "steps",
    criticalSteps: 4,
    totalWork: 4,
    parallelism: 2,
    done: 2,
    total: 4,
    toolCalls: 18,
    tree: [
      {
        id: "phase:build",
        title: "Build",
        state: "active",
        children: [
          { id: "w1", title: "Worker A", state: "done", toolCalls: 8, rounds: 2 },
          { id: "w2", title: "Worker B", state: "active", toolCalls: 10, estimatedCalls: 14 },
          { id: "w3", title: "Worker C", state: "waiting" },
        ],
      },
    ],
  };
}

describe("renderAgyStatuslineMultiline", () => {
  test("hides completely when idle, offline, or filtered out", () => {
    expect(renderAgyStatuslineMultiline(null)).toEqual([]);
    expect(renderAgyStatuslineMultiline(makeDoc([]))).toEqual([]);
    const idleDoc = makeDoc([
      {
        ...missionItem("m-idle", "Idle", undefined),
        progress: undefined,
      },
    ]);
    expect(renderAgyStatuslineMultiline(idleDoc)).toEqual([]);
    expect(renderAgyStatuslineMultiline(makeDoc([missionItem("m-1", "Repo", boundedProgress(4, 6), 2)]), {
      mission: "m-missing",
    })).toEqual([]);
  });

  test("renders one standalone activity as one Braille line without an overall summary", () => {
    const session = sessionItem(
      "s-1",
      "Fix renderer",
      unboundedProgress(2, { toolCalls: 5, estimatedRounds: 20 }),
    );
    const lines = renderAgyStatuslineMultiline(makeDoc([session]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("⚡ Fix renderer");
    expect(lines[0]).toBe("⚡ Fix renderer ⣿⣦⣀⣀⣀⣀ 5 calls");
    expect(lines[0]).not.toContain("[");
    expect(lines[0]).toContain("5 calls");
    expect(lines[0]).not.toContain("active");
    expect(displayWidth(lines[0]!)).toBeLessThanOrEqual(100);
  });

  test("renders one swarm with nested children as a phase-segmented run line plus child cells", () => {
    const doc = makeDoc([missionItem("m-swarm", "Ship feature", swarmProgress(), 2)]);
    const lines = renderAgyStatuslineMultiline(doc);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("⚡ Ship feature");
    expect(lines[0]).toContain("━");
    expect(lines[0]).toContain("2/4");
    expect(lines[0]).toContain("2w");
    expect(lines[0]).toContain("18 calls");
    expect(lines[1]).toContain("   ");
    expect(lines[1]).toContain("✓1");
    expect(lines[1]).toContain("Worker B ⣿⣿⣿⣀");
    expect(lines[1]).not.toContain("Worker B [");
    expect(lines[1]).not.toContain("10");
    expect(lines[1]).toContain("◦1");
    expect(lines.join("\n")).not.toContain("phase:build");
    expect(lines.every((line) => displayWidth(line) <= 100)).toBe(true);

    const asciiLines = renderAgyStatuslineMultiline(doc, { ascii: true });
    expect(asciiLines[0]).not.toContain("━");
    expect(asciiLines[0]).toMatch(/[#.!x-]+/);
    expect(asciiLines[1]).not.toMatch(/[⣀⣄⣤⣦⣶⣷⣿⢸]/);
  });

  test("uses bracketless waterline bars and strips dangling badge separators", () => {
    const doc = makeDoc([
      missionItem("m-a", "Ship feature", swarmProgress(), 2),
      missionItem("m-b", "Second mission", boundedProgress(1, 4), 1),
      sessionItem("s-badge", "ncode · minimax/DeepSeek-Flash", unboundedProgress(2, { toolCalls: 5 })),
    ]);
    const lines = renderAgyStatuslineMultiline(doc);
    expect(lines.every((line) => !line.includes("["))).toBe(true);
    const badgeRow = lines.find((line) => line.includes("ncode"));
    expect(badgeRow).toBeDefined();
    expect(badgeRow).toContain("   ↳ ncode ");
    expect(badgeRow).not.toContain("ncode ·");
    expect(badgeRow).toMatch(/[⣀⣄⣤⣦⣶⣷⣿]/);

    const asciiLines = renderAgyStatuslineMultiline(
      makeDoc([sessionItem("s-one", "Only session", unboundedProgress(2, { toolCalls: 5 }))]),
      { ascii: true },
    );
    expect(asciiLines).toHaveLength(1);
    expect(asciiLines[0]).not.toContain("[");
    expect(asciiLines[0]).not.toMatch(/[⣀⣄⣤⣦⣶⣷⣿⢸]/);
  });

  test("keeps 0/N working phase bars visibly unfinished across plain, color, and ASCII", () => {
    const progress: ProgressSummary = {
      unit: "steps",
      criticalSteps: 5,
      totalWork: 5,
      parallelism: 5,
      done: 0,
      total: 5,
      toolCalls: 12,
      tree: [
        {
          id: "phase:a",
          title: "A",
          state: "active",
          children: [
            { id: "w1", title: "Worker 1", state: "active", toolCalls: 2 },
            { id: "w2", title: "Worker 2", state: "active", toolCalls: 3 },
            { id: "w3", title: "Worker 3", state: "active", toolCalls: 4 },
            { id: "w4", title: "Worker 4", state: "active", toolCalls: 3 },
          ],
        },
      ],
    };
    const doc = makeDoc([missionItem("m-zero", "Rollout", progress, 4)]);
    const plain = renderAgyStatuslineMultiline(doc);
    expect(plain[0]).toContain("0/5");
    expect(plain[0]).toContain("┄");
    expect(plain[0]).not.toContain("━");

    const ascii = renderAgyStatuslineMultiline(doc, { ascii: true });
    expect(ascii[0]).toContain("0/5");
    expect(ascii[0]).toContain(".");
    expect(ascii[0]).not.toContain("#");

    const colored = renderAgyStatuslineMultiline(doc, { color: true });
    expect(colored[0]).toContain("\x1b[34m");
    expect(colored[0]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain[0]);
    expect(colored[0]).not.toContain("\x1b[32m");
  });

  test("renders multi-task summary with an inline pinned session tail and focused active row in two lines", () => {
    const missionA: Item = {
      ...missionItem("m-a", "Ship feature", swarmProgress(), 2),
      progress: {
        ...swarmProgress(),
        tree: [
          {
            id: "phase:build",
            title: "Build",
            state: "active",
            children: [{ id: "w1", title: "Worker A", state: "active", toolCalls: 4, owner: "s-current" }],
          },
        ],
      },
    };
    const missionB = missionItem("m-b", "Fix docs", boundedProgress(1, 4), 1);
    const currentSession = sessionItem(
      "s-current",
      "Current session work",
      unboundedProgress(6, { toolCalls: 7, estimatedRounds: 20 }),
      { root: "/work/project" },
    );
    const doc = makeDoc([missionA, missionB, currentSession]);

    const lines = renderAgyStatuslineMultiline(doc, { currentSessionId: "s-current" });
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("⚡ 2 ");
    expect(lines[0]).toContain("━");
    expect(lines[0]).toContain("✓");
    expect(lines[0]).toContain("▶");
    expect(lines[0]).toContain("◦");
    expect(lines[0]).toContain("calls");
    expect(lines[0]).toContain("│  Session ");
    expect(lines[0]).toContain("7 calls");
    expect(lines[1]).toContain("   ↳ Ship feature");
    expect(lines[1]).toContain("Worker A");
    expect(lines[2]).toContain("   ↳ Fix docs");

    const byStdin = renderAgyStatuslineMultiline(doc, {
      stdin: { valid: true, conversationId: "s-current" },
    });
    expect(byStdin).toHaveLength(3);
    expect(byStdin[0]).toContain("│  Session ");
    const byCwd = renderAgyStatuslineMultiline(doc, {
      stdin: { valid: true, cwd: "/work/project" },
    });
    expect(byCwd).toHaveLength(3);
    expect(byCwd[0]).toContain("│  Session ");
    expect(byCwd[0]).toContain("7 calls");
  });

  test("highlights attention and failures with yellow/red SGR and keeps resets", () => {
    const failing = missionItem("m-fail", "Broken run", {
      ...boundedProgress(1, 4),
      tree: [
        { id: "a", title: "Blocked step", state: "blocked" },
        { id: "b", title: "Failed step", state: "failed" },
        { id: "c", title: "Working step", state: "active", toolCalls: 3 },
      ],
    }, 1);
    const doc = makeDoc([failing, missionItem("m-ok", "Healthy run", boundedProgress(1, 2), 1)]);
    const plain = renderAgyStatuslineMultiline(doc);
    expect(plain[0]).toContain("!1");
    expect(plain[0]).toContain("✗1");
    expect(plain[0]).not.toContain("\x1b");

    const colored = renderAgyStatuslineMultiline(doc, { color: true });
    expect(colored[0]).toContain("\x1b[33m!1");
    expect(colored[0]).toContain("\x1b[31m✗1");
    expect(colored[0]!.endsWith("\x1b[0m")).toBe(true);
    expect(colored.join("\n")).not.toContain("\x1b]");
    expect(colored[0]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain[0]);
  });

  test("supports the row selector for single-line widgets", () => {
    const doc = makeDoc([
      missionItem("m-a", "Ship feature", swarmProgress(), 2),
      missionItem("m-b", "Fix docs", boundedProgress(1, 4), 1),
      sessionItem("s-pin", "Pinned session", unboundedProgress(3, { toolCalls: 4 })),
    ]);
    const all = renderAgyStatuslineMultiline(doc, { currentSessionId: "s-pin" });
    expect(all).toHaveLength(3);
    expect(renderAgyStatuslineMultiline(doc, { currentSessionId: "s-pin", row: "summary" })).toEqual([all[0]]);
    expect(renderAgyStatuslineMultiline(doc, { currentSessionId: "s-pin", row: "active" })).toEqual(all.slice(1));
    const sessionRow = renderAgyStatuslineMultiline(doc, { currentSessionId: "s-pin", row: "session" });
    expect(sessionRow).toHaveLength(1);
    expect(sessionRow[0]).toContain("   ↳ Session ");
    expect(sessionRow[0]).toContain("4 calls");
    expect(sessionRow[0]).toContain("Pinned session");

    const standalone = renderAgyStatuslineMultiline(
      makeDoc([sessionItem("s-only", "Only task", unboundedProgress(2, { toolCalls: 3 }))]),
    );
    expect(standalone).toHaveLength(1);
    expect(
      renderAgyStatuslineMultiline(
        makeDoc([sessionItem("s-only", "Only task", unboundedProgress(2, { toolCalls: 3 }))]),
        { row: "session" },
      ),
    ).toEqual([]);
  });

  test("matches explicit pinned session ids before cwd fallback and excludes the actual primary", () => {
    const first = sessionItem("s-first", "First session", unboundedProgress(2, { toolCalls: 3 }), {
      root: "/work/project",
    });
    const explicit = sessionItem("s-explicit", "Explicit session", unboundedProgress(2, { toolCalls: 5 }), {
      root: "/work/project",
    });
    const twoSessions = makeDoc([first, explicit]);

    const byId = renderAgyStatuslineMultiline(twoSessions, {
      currentSessionId: "s-explicit",
      currentCwd: "/work/project",
    });
    expect(byId).toHaveLength(2);
    expect(byId[0]).toContain("│  Session ");
    expect(byId[0]).toContain("5 calls");
    expect(byId[1]).toContain("First session");
    expect(byId[1]).not.toContain("Explicit session");

    const focused = renderAgyStatuslineMultiline(twoSessions, {
      focus: "s-first",
      currentSessionId: "s-explicit",
      currentCwd: "/work/project",
    });
    expect(focused).toHaveLength(2);
    expect(focused[0]).toContain("│  Session ");
    expect(focused[0]).toContain("5 calls");
    expect(focused[1]).toContain("First session");
    expect(focused[1]).not.toContain("Explicit session");

    const nestedMission = missionItem("m-nested", "Nested swarm", swarmProgress(), 1);
    const selectedZeroFirst = makeDoc([first, nestedMission]);
    const pinnedSelectedZero = renderAgyStatuslineMultiline(selectedZeroFirst, {
      currentSessionId: "s-first",
    });
    expect(pinnedSelectedZero).toHaveLength(2);
    expect(pinnedSelectedZero.filter((line) => line.includes("Nested swarm"))).toHaveLength(1);
    expect(pinnedSelectedZero[0]).toContain("│  Session ");
    expect(pinnedSelectedZero[0]).toContain("3 calls");
    expect(pinnedSelectedZero[1]).toContain("Nested swarm");

    const second = sessionItem("s-second", "Second session", unboundedProgress(1, { toolCalls: 2 }), {
      root: "/work/project",
    });
    const noSwarm = makeDoc([first, second]);
    const primaryPinned = renderAgyStatuslineMultiline(noSwarm, {
      currentSessionId: "s-first",
      currentCwd: "/work/project",
    });
    expect(primaryPinned).toHaveLength(3);
    expect(primaryPinned[1]).toContain("First session");
    expect(primaryPinned[2]).toContain("Second session");
    expect(primaryPinned[0]).not.toContain("│  Session");
    expect(primaryPinned.some((line) => line.includes("↳ Session"))).toBe(false);
  });

  test("renders crisp multiline and single-line titles and keeps the inline session tail whole", () => {
    const longTitle = "Extremely long deployment pipeline title that fills width";
    const session = sessionItem("s-long", longTitle, unboundedProgress(2, { toolCalls: 5 }));
    const standalone = renderAgyStatuslineMultiline(makeDoc([session]), { width: 120 })[0]!;
    expect(standalone).toContain(truncateToWidth(longTitle, 22));
    expect(standalone).not.toContain(longTitle);
    expect(displayWidth(standalone)).toBeLessThanOrEqual(120);

    const swarm = missionItem("m-long", longTitle, swarmProgress(), 2);
    const runLine = renderAgyStatuslineMultiline(makeDoc([swarm]), { width: 120 })[0]!;
    expect(runLine).toContain(truncateToWidth(longTitle, 22));
    expect(runLine).not.toContain(longTitle);

    const single = renderAgyStatusline(makeDoc([session]), { width: 120 });
    expect(single).toContain(truncateToWidth(longTitle, 28));
    expect(single).not.toContain(longTitle);
    expect(displayWidth(single)).toBeLessThanOrEqual(120);

    const missionA = missionItem("m-a", "Ship feature", swarmProgress(), 2);
    const missionB = missionItem("m-b", "Fix docs", boundedProgress(1, 4), 1);
    const current = sessionItem("s-wide", "Wide session", unboundedProgress(6, { toolCalls: 7 }), {
      root: "/work/project",
    });
    const doc = makeDoc([missionA, missionB, current]);
    const wide = renderAgyStatuslineMultiline(doc, { currentSessionId: "s-wide", width: 120 });
    expect(wide).toHaveLength(3);
    expect(wide[0]).toContain("│  Session ");
    expect(wide[0]).toContain("7 calls");
    expect(displayWidth(wide[0]!)).toBeLessThanOrEqual(120);

    const narrow = renderAgyStatuslineMultiline(doc, { currentSessionId: "s-wide", width: 44 });
    expect(narrow).toHaveLength(3);
    expect(narrow[0]).not.toContain("│  Session");
    expect(narrow.every((line) => displayWidth(line) <= 44)).toBe(true);

    const narrowSessionRow = renderAgyStatuslineMultiline(doc, {
      currentSessionId: "s-wide",
      width: 44,
      row: "session",
    });
    expect(narrowSessionRow).toHaveLength(1);
    expect(narrowSessionRow[0]).toContain("Session ");
    expect(narrowSessionRow[0]).not.toContain("Session [");
    expect(displayWidth(narrowSessionRow[0]!)).toBeLessThanOrEqual(44);
  });

  test("merges linked dev.start wrapper runs into rich swarms, uses short worker handles, and formats human elapsed durations", () => {
    const baseNow = 1_750_000_000_000;
    const makeTimedDoc = (items: Item[], elapsedSec: number): GlanceDoc => ({
      ...makeDoc(items),
      asOf: baseNow + elapsedSec * 1000,
    });

    const devRunA = runItem("run-dev-a", "Continuity overhaul", boundedProgress(1, 4), {
      related: [{ kind: "mission", id: "m_a" }],
    });
    const missionA: Item = {
      ...missionItem(
        "m_a",
        "Overhaul the entire subsystem with a very long raw request description that should not dominate the bar",
        {
          unit: "steps",
          criticalSteps: 8,
          totalWork: 16,
          parallelism: 2,
          done: 0,
          total: 4,
          toolCalls: 420,
          tree: [
            {
              id: "delivery",
              title: "Delivery",
              state: "active",
              children: [
                {
                  id: "observer",
                  title: "Concurrent event-driven distillation and observer effort",
                  owner: "observer",
                  state: "active",
                  toolCalls: 211,
                },
                {
                  id: "sources",
                  title: "Active incarnation and parent stitching lifecycle",
                  owner: "sources",
                  state: "active",
                  toolCalls: 142,
                },
                {
                  id: "review",
                  title: "Independent cross-vendor verification of integrated commit",
                  owner: "review",
                  state: "waiting",
                },
              ],
            },
          ],
        },
        2,
      ),
      measures: [
        { kind: "count", value: 2, label: "activeWorkers" },
        { kind: "time", at: baseNow, meaning: "since" },
      ],
    };
    const devRunB = runItem("run-dev-b", "Replay harness", boundedProgress(1, 4), {
      related: [{ kind: "mission", id: "m_b" }],
    });
    const missionB: Item = {
      ...missionItem("m_b", "Deliver replay harness and scoreboard across all packages", swarmProgress(), 2),
      measures: [
        { kind: "count", value: 2, label: "activeWorkers" },
        { kind: "time", at: baseNow + 60_000, meaning: "since" },
      ],
    };

    const at45s = renderAgyStatuslineMultiline(makeTimedDoc([missionA, missionB, devRunA, devRunB], 45), { width: 120 });
    expect(at45s).toHaveLength(3);
    expect(at45s[0]).toContain("⚡ 2 ");
    expect(at45s[0]).toContain("45s");
    expect(at45s[0]).toContain("438 calls");
    expect(at45s[0]).not.toContain("◷");
    expect(at45s[0]).toContain("◦");
    expect(at45s[1]).toContain("Continuity");
    expect(at45s[1]).toContain("observer ⣷⣶⣶⣶");
    expect(at45s[1]).not.toContain("observer [");
    expect(at45s[1]).not.toContain("⢸");
    expect(at45s[1]).not.toContain("211");
    expect(at45s[1]).toContain("sources ⣶⣶⣶⣤");
    expect(at45s[1]).not.toContain("142");
    expect(at45s[1]).toContain("◦1");
    expect(at45s[1]).not.toContain("Concurrent event-driv");
    expect(at45s[2]).toContain("Replay harness");
    expect(at45s[2]).toContain("✓1");
    expect(at45s[2]).toContain("Worker B");
    expect(at45s[2]).toContain("◦1");

    const badgedMission: Item = { ...missionA, badge: "Continuity" };
    const badged = renderAgyStatuslineMultiline(makeTimedDoc([badgedMission, missionB, devRunB], 45), { width: 120 });
    expect(badged[1]).toContain("Continuity");
    expect(badged[1]).not.toContain("Overhaul");

    const at42m = renderAgyStatuslineMultiline(makeTimedDoc([missionA, missionB, devRunA, devRunB], 42 * 60), { width: 120 });
    expect(at42m[0]).toContain("42m");
    expect(at42m[0]).not.toContain("2520s");

    const at1h15m = renderAgyStatuslineMultiline(makeTimedDoc([missionA, missionB, devRunA, devRunB], 75 * 60), { width: 120 });
    expect(at1h15m[0]).toContain("1h15m");

    const at1d2h = renderAgyStatuslineMultiline(makeTimedDoc([missionA, missionB, devRunA, devRunB], 26 * 3600), { width: 120 });
    expect(at1d2h[0]).toContain("1d2h");

    const colored = renderAgyStatuslineMultiline(makeTimedDoc([missionA, missionB, devRunA, devRunB], 42 * 60), {
      width: 120,
      color: true,
    });
    expect(colored[1]).toContain("\x1b[36m⣷⣶⣶⣶");
    expect(colored[1]!.replace(/\x1b\[[0-9;]*m/g, "")).toBe(at42m[1]);
  });

  test("does not treat child.total as work ticks for zero-work children", () => {
    const tree: ProgressSummary["tree"] = [
      {
        id: "phase:zero",
        title: "Phase",
        state: "active",
        children: [{ id: "w-zero", title: "Zero child", state: "active", total: 5 }],
      },
    ];
    const doc = makeDoc([missionItem("m-zero", "Zero swarm", { ...swarmProgress(), tree }, 1)]);
    const lines = renderAgyStatuslineMultiline(doc);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("Zero child");
    expect(lines[1]).not.toContain("[");
    expect(lines[1]).not.toContain("⣿");
  });

  test("clamps widths, uses stdin terminal width, and sanitizes hostile labels", () => {
    const hostile = "bad\u001b[31mred\u202Ename\nnext 中文";
    const item: Item = {
      ...missionItem("m-hostile", hostile, {
        ...swarmProgress(),
        tree: [
          {
            id: "n-hostile",
            title: hostile,
            state: "active",
            children: [
              { id: "c-hostile", title: hostile, state: "active", toolCalls: 4 },
              { id: "c-done", title: "Done worker", state: "done", toolCalls: 2 },
            ],
          },
        ],
      }, 1),
    };
    const doc = makeDoc([item, missionItem("m-2", "Second", boundedProgress(1, 2), 1)]);
    const lines = renderAgyStatuslineMultiline(doc, { width: 28 });
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(28);
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("\u202E");
      expect(line).not.toContain("\n");
    }

    const fromStdin = renderAgyStatuslineMultiline(makeDoc([missionItem("m-1", "Repo", boundedProgress(4, 6), 2)]), {
      stdin: { valid: true, terminalWidth: 24 },
    });
    expect(fromStdin.every((line) => displayWidth(line) <= 24)).toBe(true);

    const narrow = renderAgyStatuslineMultiline(doc, { width: 8 });
    expect(narrow.every((line) => displayWidth(line) <= 8)).toBe(true);
    const coloredNarrow = renderAgyStatuslineMultiline(doc, { width: 12, color: true });
    for (const line of coloredNarrow) {
      expect(displayWidth(line.replace(/\x1b\[[0-9;]*m/g, ""))).toBeLessThanOrEqual(12);
      expect(line).not.toContain("\u001b]");
    }
  });
});

describe("runWrappedStatuslineCommand", () => {
  test("preserves exact wrapped bytes, including missing LF, trailing blank lines, CRLF, and newline-only output", async () => {
    expect(await runWrappedStatuslineCommand("printf 'no-lf'", "", 1000, { preserveLines: true })).toBe("no-lf");
    expect(await runWrappedStatuslineCommand("printf 'one\\ntwo\\n\\n'", "", 1000, { preserveLines: true })).toBe(
      "one\ntwo\n\n",
    );
    expect(
      await runWrappedStatuslineCommand("printf 'crlf one\\r\\ncrlf two\\r\\n'", "", 1000, { preserveLines: true }),
    ).toBe("crlf one\r\ncrlf two\r\n");
    expect(await runWrappedStatuslineCommand("printf '\\n'", "", 1000, { preserveLines: true })).toBe("\n");
    expect(await runWrappedStatuslineCommand("printf 'a\\nb'", "", 1000)).toBe("a b");
  });

  test("enforces a strict timeout even when a descendant keeps stdout open", async () => {
    const started = performance.now();
    const out = await runWrappedStatuslineCommand("printf early; sleep 5 &", "", 200, { preserveLines: true });
    expect(performance.now() - started).toBeLessThan(2000);
    expect(out === "" || out.startsWith("early")).toBe(true);
  });

  test("keeps the strict timeout for non-multiline clients without using a detached process group", async () => {
    const started = performance.now();
    const out = await runWrappedStatuslineCommand("printf early; sleep 1 &", "", 150);
    expect(performance.now() - started).toBeLessThan(1500);
    expect(out === "" || out === "early").toBe(true);
  });
});
