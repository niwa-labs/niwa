import { expect, test } from "bun:test";

import { actionName } from "@niwa-labs/core";
import type { ActionDescription, Description, PluginDescription, PluginName } from "@niwa-labs/core";
import {
  INLINE_ACTIONS_LIMIT,
  builtinHelp,
  publicCliActions,
  renderActionHelp,
  renderHelpTopic,
  renderOverview,
  wantsHelp,
} from "@niwa-labs/cli";

function mockAction(
  name: string,
  opts: Partial<Omit<ActionDescription, "name">> & { pluginName?: string } = {},
): ActionDescription {
  return {
    name: actionName(name),
    description: opts.description ?? `Run ${name}.`,
    recovery: opts.recovery ?? "repeat",
    effect: opts.effect ?? "read",
    ...(opts.internal === undefined ? {} : { internal: opts.internal }),
    ...(opts.pluginName === undefined ? {} : { plugin: opts.pluginName as PluginName }),
    input: opts.input ?? { type: "object", properties: {} },
    output: opts.output ?? { type: "object", properties: {} },
  };
}

function mockPlugin(name: string, summary?: string, skill?: string): PluginDescription {
  return {
    name: name as PluginName,
    ...(summary === undefined ? {} : { summary }),
    ...(skill === undefined ? {} : { skill }),
  };
}

test("publicCliActions excludes internal actions, flow.*, and session.start.*", () => {
  const description: Description = {
    actions: [
      mockAction("workflow.start", { pluginName: "workflow" }),
      mockAction("flow.wf-1d5087", { pluginName: "workflow", description: "Remove old worktrees." }),
      mockAction("session.start", { pluginName: "sessions" }),
      mockAction("session.start.agy", { pluginName: "sessions" }),
      mockAction("niwa.host.stop", { pluginName: "host", internal: true }),
      mockAction("box.read", { pluginName: "box" }),
      mockAction("agent.internal.turn.queue", { pluginName: "agents" }),
      mockAction("memory._record", { pluginName: "memory" }),
    ],
    types: [],
  };

  expect(publicCliActions(description).map((a) => a.name)).toEqual([
    actionName("session.start"),
    actionName("workflow.start"),
  ]);
});

test("renderOverview shows commands first and lists actions inline on small hosts without flag spam or generated actions", () => {
  const description: Description = {
    actions: [
      mockAction("surface.greet", {
        pluginName: "surface",
        description: "Greet a caller.",
        input: {
          type: "object",
          properties: { text: { type: "string", description: "Text to greet" } },
          required: ["text"],
        },
      }),
      mockAction("flow.wf-1d5087", { pluginName: "workflow" }),
      mockAction("session.start.codex", { pluginName: "sessions" }),
      mockAction("niwa.host.stop", { pluginName: "host", internal: true }),
    ],
    types: [],
    plugins: [mockPlugin("surface", "Surface demo")],
  };

  const out = renderOverview(description);
  expect(out.indexOf("Commands:")).toBeLessThan(out.indexOf("Actions"));
  expect(out).toContain("surface.greet");
  expect(out).toContain("Greet a caller.");
  expect(out).not.toContain("--text:");
  expect(out).not.toContain("flow.wf-1d5087");
  expect(out).not.toContain("session.start.codex");
  expect(out).not.toContain("niwa.host.stop");
});

test("renderOverview switches to compact domain listing on large hosts", () => {
  const actions: ActionDescription[] = [
    mockAction("flow.wf-1d5087", { pluginName: "workflow" }),
    mockAction("session.start.agy", { pluginName: "sessions" }),
    mockAction("box.write", { pluginName: "box", internal: true }),
  ];
  for (let i = 0; i < INLINE_ACTIONS_LIMIT + 5; i += 1) {
    actions.push(
      mockAction(`alpha.op-${String(i).padStart(2, "0")}`, {
        pluginName: i < 15 ? "alpha" : "beta",
        description: `Alpha operation ${String(i)}.`,
      }),
    );
  }
  const description: Description = {
    actions,
    types: [],
    plugins: [
      mockPlugin("alpha", "Alpha domain summary", "niwa-alpha"),
      mockPlugin("beta", "Beta domain summary"),
    ],
  };

  const out = renderOverview(description);
  expect(out).toContain(`Domains (${String(INLINE_ACTIONS_LIMIT + 5)} actions;`);
  expect(out).toContain("alpha");
  expect(out).toContain("(15)");
  expect(out).toContain("Alpha domain summary");
  expect(out).toContain("beta");
  expect(out).not.toContain("alpha.op-00");
  expect(out).not.toContain("flow.wf-1d5087");
  expect(out).not.toContain("session.start.agy");
  expect(out).not.toContain("box.write");
});

test("renderOverview offline lists all core CLI commands including serve, web, and progress", () => {
  const out = renderOverview();
  expect(out).toContain("serve [-d] <file>");
  expect(out).toContain("web [--port N]");
  expect(out).toContain("mcp [--catalog MODE]");
  expect(out).toContain("progress");
  expect(out).toContain("No host answers");
  expect(builtinHelp("progress")).toContain("--human");
  expect(builtinHelp("progress")).toContain("--agent");
  expect(builtinHelp("progress")).toContain("--watch");
  const statusline = builtinHelp("statusline") ?? "";
  expect(statusline).toContain("claude|tmux|zsh|starship|agy");
  expect(statusline).toContain("--mission <id>");
  expect(statusline).toContain("--here");
  expect(statusline).toContain("--global");
  expect(statusline).toContain("--ascii");
  expect(statusline).toContain("--color");
  expect(statusline).toContain("--multiline");
  expect(statusline).toContain("--row <summary|active|session>");
});

test("renderHelpTopic supports domains, exact actions, prefixes, keywords, --all, and explicit flow.<id>", () => {
  const description: Description = {
    actions: [
      mockAction("workflow.start", {
        pluginName: "workflow",
        description: "Start a workflow run.",
        effect: "write",
        input: {
          type: "object",
          properties: {
            id: { type: "string", description: "Registered workflow id" },
            box: { type: "boolean", description: "Run inside sandbox" },
          },
          required: ["id"],
        },
      }),
      mockAction("workflow.list", { pluginName: "workflow", description: "List registered workflows." }),
      mockAction("flow.wf-1d5087", { pluginName: "workflow", description: "Cleanup merged worktrees." }),
      mockAction("niwa.host.status", { pluginName: "host", description: "Read host status." }),
    ],
    types: [],
    plugins: [mockPlugin("workflow", "Durable workflow scripts", "niwa-workflows")],
  };
  const aliases = { status: "niwa.host.status", stop: "niwa.host.stop" };

  // Domain listing omits flow.* and prints skill tag.
  const domain = renderHelpTopic(description, ["workflow"], aliases);
  expect(domain.ok).toBe(true);
  expect(domain.output).toContain("workflow — Durable workflow scripts (skill: niwa-workflows)");
  expect(domain.output).toContain("workflow.start");
  expect(domain.output).toContain("workflow.list");
  expect(domain.output).not.toContain("flow.wf-1d5087");

  // Exact action shows options, required marker, sandbox hint when `box` exists, and metadata.
  const exact = renderHelpTopic(description, ["workflow.start"], aliases);
  expect(exact.ok).toBe(true);
  expect(exact.output).toContain("usage: niwa workflow.start [options]");
  expect(exact.output).toContain("--id <string>");
  expect(exact.output).toContain("(required) Registered workflow id");
  expect(exact.output).toContain("--box [boolean]");
  expect(exact.output).toContain("Sandbox: --allow <item>");
  expect(exact.output).toContain("Effect: write");

  // Explicit flow.<id> lookup still works on demand.
  const flowExact = renderHelpTopic(description, ["flow.wf-1d5087"], aliases);
  expect(flowExact.ok).toBe(true);
  expect(flowExact.output).toContain("usage: niwa flow.wf-1d5087");
  expect(flowExact.output).toContain("Cleanup merged worktrees.");

  // --all lists public actions grouped by domain, excluding flow.*.
  const all = renderHelpTopic(description, ["--all"], aliases);
  expect(all.ok).toBe(true);
  expect(all.output).toContain("workflow.start");
  expect(all.output).not.toContain("flow.wf-1d5087");

  // Alias `status` renders `niwa status` help from niwa.host.status.
  const statusHelp = renderHelpTopic(description, ["status"], aliases);
  expect(statusHelp.ok).toBe(true);
  expect(statusHelp.output).toContain("usage: niwa status");

  // Unknown topic fails cleanly.
  const missing = renderHelpTopic(description, ["nonexistent-xyz"], aliases);
  expect(missing.ok).toBe(false);
  expect(missing.output).toContain('no command, domain, or action matching "nonexistent-xyz"');
});

test("renderActionHelp omits sandbox hint for actions without a box field and formats short enums", () => {
  const action = mockAction("session.list", {
    pluginName: "sessions",
    description: "List sessions.",
    input: {
      type: "object",
      properties: {
        detail: { type: "string", enum: ["summary", "full"], description: "Response detail level" },
      },
    },
  });
  const out = renderActionHelp(action);
  expect(out).toContain("--detail <summary|full>");
  expect(out).not.toContain("Sandbox:");
});

test("wantsHelp detects --help/-h flags without confusing value arguments or explicit help fields", () => {
  const greet = mockAction("surface.greet", {
    input: {
      type: "object",
      properties: {
        text: { type: "string" },
        loud: { type: "boolean" },
      },
    },
  });
  const hasHelpField = mockAction("custom.doc", {
    input: { type: "object", properties: { help: { type: "string" } } },
  });

  expect(wantsHelp(["--help"], greet)).toBe(true);
  expect(wantsHelp(["-h"], greet)).toBe(true);
  expect(wantsHelp(["--loud", "--help"], greet)).toBe(true);
  expect(wantsHelp(["--text", "-h"], greet)).toBe(false);
  expect(wantsHelp(["--text", "--help"], greet)).toBe(false);
  expect(wantsHelp(["--json", '{"a":"--help"}'], greet)).toBe(false);
  expect(wantsHelp(["--help"], hasHelpField)).toBe(false);
  expect(builtinHelp("mcp")).toContain("--catalog");
});
