// Tests for Antigravity CLI status line rendering and progress-first single-line format.

import { describe, expect, test } from "bun:test";

import type { GlanceDoc, Item, ProgressSummary } from "@niwa-labs/surface/contract";

import {
  displayWidth,
  formatGlanceSingleLine,
  renderAgyStatusline,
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
    origin: "system",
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
      origin: "system",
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
