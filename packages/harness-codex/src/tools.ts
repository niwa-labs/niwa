/** Codex's own tools, as the common model describes them. */

import { z } from "zod";

import { shapeOf } from "@niwa-labs/harness";
import type { Checklist, ToolShape, ToolTable } from "@niwa-labs/harness";

/** The tools Codex gives its model. */
export const CODEX_TOOLS: ToolTable = {
  shell: { category: "shell", target: ["command", "cmd"] },
  local_shell: { category: "shell", target: ["command", "cmd"] },
  "container.exec": { category: "shell", target: ["command", "cmd"] },
  shell_command: { category: "shell", target: ["command", "cmd"] },
  exec: { category: "shell", target: ["command", "cmd"] },
  exec_command: { category: "shell", target: ["cmd", "command"] },
  write_stdin: { category: "shell", target: ["session_id"] },
  apply_patch: { category: "edit" },
  view_image: { category: "read", target: ["path"] },
  web_search: { category: "web", target: ["query"] },
  update_plan: { category: "plan" },
  spawn_agent: { category: "subagent", target: ["message", "prompt"] },
  send_input: { category: "subagent", target: ["message"] },
  wait: { category: "subagent" },
  wait_agent: { category: "subagent" },
  resume_agent: { category: "subagent" },
  close_agent: { category: "subagent" },
};

/**
 * An MCP tool, as Codex names it to the model: the server and the tool joined by `__`, with or
 * without the `mcp__` prefix of newer builds.
 */
function isMcp(name: string): boolean {
  return name.includes("__");
}

/** The files an `apply_patch` touches, in the order its patch names them; a file it moves is named by where it goes. */
export function patchedFiles(patch: string): string[] {
  const files: string[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
    const path = match[1]?.trim();
    if (path !== undefined && path.length > 0 && !files.includes(path)) files.push(path);
  }
  return files;
}

/** A call of a Codex tool, in the common model's words. A patch is about the first file it names, and lists all of them when it names several. */
export function codexToolShape(name: string, input: unknown): ToolShape {
  const shape = shapeOf(CODEX_TOOLS, name, input, isMcp);
  if (name === "exec" && shape.target === undefined && typeof input === "string") {
    const command = input.replace(/\s+/g, " ").trim();
    return command.length > 0 ? { ...shape, target: command } : shape;
  }
  if (name !== "apply_patch") return shape;
  const patch = typeof input === "string" ? input : typeof input === "object" && input !== null ? Object.getOwnPropertyDescriptor(input, "input")?.value : undefined;
  const files = typeof patch === "string" ? patchedFiles(patch) : [];
  const first = files[0];
  if (first === undefined) return shape;
  return files.length > 1 ? { ...shape, target: first, paths: files } : { ...shape, target: first };
}

/** The arguments of Codex's `update_plan`: the whole plan, each step with its state. */
const UpdatePlanArgs = z.object({
  explanation: z.string().nullish(),
  plan: z.array(z.object({ step: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })),
});

const PLAN_STATES = { pending: "pending", in_progress: "active", completed: "done" } as const;

/** The checklist a call leaves, when it is an `update_plan` whose arguments Codex would accept. */
export function codexChecklist(name: string, input: unknown): Checklist | undefined {
  if (name !== "update_plan") return undefined;
  const parsed = UpdatePlanArgs.safeParse(input);
  if (!parsed.success) return undefined;
  return { items: parsed.data.plan.map((step) => ({ text: step.step, state: PLAN_STATES[step.status] })) };
}
