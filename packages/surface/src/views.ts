/**
 * Built-in views and default placements (§2.4–§2.5).
 */

import {
  target,
  view,
  type PlacementSpec,
  type ViewSpec,
} from "./contract.ts";

export const BUILTIN_VIEW_IDS = [
  "line",
  "repo",
  "self",
  "home",
  "inbox",
  "ops",
  "morning",
  "ship",
  "missions",
  "progress",
  "brief",
  "nudge",
] as const;

export type BuiltinViewId = (typeof BUILTIN_VIEW_IDS)[number];

/** Built-in view catalog for surface reads and placements. */
export const BUILTIN_VIEWS: Readonly<Record<BuiltinViewId, ViewSpec>> = {
  line: view({
    maxItems: 3,
    sections: [
      {
        id: "decisions",
        title: "Decisions",
        select: [
          "requests.open",
          "swarm.decisions",
          "sessions.questions",
          "rin.inbox",
          "pools.operations",
        ],
        maxItems: 2,
        more: target.view("inbox"),
      },
      {
        id: "work",
        title: "Active",
        select: ["sessions.running", "workflows.runs", "swarm.missions", "git.here"],
        maxItems: 2,
      },
      {
        id: "constraints",
        title: "Limits",
        select: ["pools.capacity", "pools.cooling", "watch.anomalies", "forge.ci", "host.health"],
        maxItems: 2,
      },
    ],
  }),

  repo: view({
    includeGlobalUrgent: true,
    sections: [
      {
        id: "project",
        title: "Project",
        select: ["git.here", "git.worktrees"],
        maxItems: 4,
      },
      {
        id: "sessions",
        title: "Sessions",
        select: ["sessions.running", "sessions.questions", "sessions.mcp", "sessions.tree"],
        maxItems: 6,
      },
      {
        id: "delivery",
        title: "Pull requests & CI",
        select: [
          "forge.prs",
          "forge.ci",
          "forge.reviews",
          "forge.merge",
          "evidence.gates",
          "mcode-stack.reviews",
          "pstack.runs",
        ],
        maxItems: 8,
        more: target.view("ship"),
      },
    ],
  }),

  self: view({
    sections: [
      {
        id: "session",
        title: "Session",
        select: [
          "sessions.running",
          "sessions.questions",
          "sessions.mcp",
          "sessions.spend",
          "sessions.tree",
        ],
        maxItems: 8,
      },
      {
        id: "tasks",
        title: "Tasks & requests",
        select: ["tasks.assigned", "requests.open", "messages.unread", "workflows.runs", "workflows.waits"],
        maxItems: 8,
      },
    ],
  }),

  home: view({
    includeGlobalUrgent: true,
    sections: [
      {
        id: "continue",
        title: "Continue work",
        select: ["sessions.running", "workflows.runs", "continuity.streams", "plan.active", "swarm.missions"],
        maxItems: 8,
      },
      {
        id: "decisions",
        title: "Decisions",
        select: [
          "requests.open",
          "swarm.decisions",
          "sessions.questions",
          "rin.inbox",
          "pools.operations",
          "commitments.due",
          "delegate.decisions",
        ],
        maxItems: 8,
        more: target.view("inbox"),
      },
      {
        id: "changes",
        title: "Recent changes",
        select: [
          "continuity.dream",
          "continuity.signals",
          "continuity.triggers",
          "forge.ci",
          "watch.anomalies",
          "rin.attention",
        ],
        maxItems: 8,
      },
      {
        id: "apps",
        title: "Apps & favorites",
        select: ["apps.pinned", "apps.errors"],
        maxItems: 6,
      },
    ],
  }),

  inbox: view({
    sections: [
      {
        id: "queue",
        title: "Needs decision",
        select: [
          "requests.open",
          "swarm.decisions",
          "sessions.questions",
          "rin.inbox",
          "rin.proposals",
          "pools.operations",
          "commitments.due",
          "delegate.decisions",
          "memory.review",
          "messages.unread",
          "tasks.assigned",
        ],
        maxItems: 24,
      },
    ],
  }),

  ops: view({
    sections: [
      {
        id: "host",
        title: "Host & access",
        select: ["host.health", "access.denials"],
        maxItems: 8,
      },
      {
        id: "pools",
        title: "Pools & quotas",
        select: ["pools.operations", "pools.capacity", "pools.cooling"],
        maxItems: 8,
      },
      {
        id: "anomalies",
        title: "Anomalies & triage",
        select: ["watch.anomalies", "triage.diagnoses", "apps.errors"],
        maxItems: 8,
      },
      {
        id: "runs",
        title: "Workflows & timers",
        select: [
          "workflows.runs",
          "workflows.waits",
          "continuity.jobs",
          "timers.errors",
          "timers.next",
          "agents.roster",
          "history.index",
        ],
        maxItems: 8,
      },
    ],
  }),

  morning: view({
    sections: [
      {
        id: "overnight",
        title: "Overnight changes",
        select: ["continuity.dream", "continuity.signals", "continuity.triggers"],
        maxItems: 8,
      },
      {
        id: "rin",
        title: "Rin & commitments",
        select: [
          "rin.attention",
          "rin.inbox",
          "rin.cases",
          "rin.proposals",
          "rin.quiet",
          "commitments.due",
          "memory.review",
          "delegate.decisions",
        ],
        maxItems: 8,
      },
      {
        id: "resume",
        title: "Resume work",
        select: ["continuity.streams", "plan.active", "sessions.running", "requests.open"],
        maxItems: 8,
      },
    ],
  }),

  ship: view({
    sections: [
      {
        id: "prs",
        title: "Pull requests",
        select: ["forge.prs", "forge.ci", "forge.reviews", "forge.merge", "forge.poll"],
        maxItems: 12,
      },
      {
        id: "gates",
        title: "Evidence & reviews",
        select: ["evidence.gates", "pstack.runs", "pstack.benny", "mcode-stack.reviews"],
        maxItems: 8,
      },
    ],
  }),

  missions: view({
    sections: [
      {
        id: "missions",
        title: "Missions",
        select: ["swarm.stalls", "swarm.decisions", "swarm.missions"],
        maxItems: 16,
      },
      {
        id: "workers",
        title: "Active work",
        select: ["sessions.running", "workflows.runs"],
        maxItems: 8,
      },
    ],
  }),

  progress: view({
    sections: [
      {
        id: "active",
        title: "Active execution",
        select: [
          "swarm.missions",
          "workflows.runs",
          "pstack.runs",
          "mcode-stack.reviews",
          "sessions.tree",
          "sessions.running",
          "plan.active",
        ],
        maxItems: 12,
      },
      {
        id: "streams",
        title: "Workstreams",
        select: ["continuity.streams"],
        maxItems: 6,
      },
    ],
  }),

  brief: view({
    maxItems: 5,
    sections: [
      {
        id: "decisions",
        title: "Pending decisions",
        select: ["requests.open", "swarm.decisions", "sessions.questions", "pools.operations"],
        maxItems: 3,
      },
      {
        id: "context",
        title: "Workspace",
        select: ["git.here", "forge.ci", "commitments.due", "watch.anomalies", "pools.capacity"],
        maxItems: 3,
      },
    ],
  }),

  nudge: view({
    minSeverity: "act",
    maxItems: 3,
    sections: [
      {
        id: "urgent",
        title: "Needs attention",
        select: [
          "requests.open",
          "swarm.decisions",
          "sessions.questions",
          "pools.operations",
          "watch.anomalies",
          "rin.inbox",
        ],
        minSeverity: "act",
        maxItems: 3,
      },
    ],
  }),
};

/** Default placement bindings across Cockpit, terminal, and harness adapters. */
export const DEFAULT_PLACEMENTS: PlacementSpec = {
  "cockpit.home": ({ localHour }) => (localHour < 11 ? "morning" : "home"),
  "cockpit.footer": "line",
  "terminal.pane": "repo",
  "claude.statusline": ({ scope }) => (scope.root ? "repo" : "line"),
  "codex.statusline": ({ scope }) => (scope.root ? "repo" : "line"),
  "agy.statusline": "progress",
  "opencode.sidebar": "repo",
  "opencode.footer": "line",
  "hook.sessionStart": "brief",
  "hook.promptSubmit": false,
};
