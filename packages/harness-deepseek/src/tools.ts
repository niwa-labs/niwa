/**
 * DeepSeek Harness tools mapped onto Niwa's common tool categories and targets, with ACP
 * `ToolKind` fallback for tools not explicitly listed by name.
 */

import { acpToolCategory } from "@niwa-labs/acp";
import { shapeOf } from "@niwa-labs/harness";
import type { ToolShape, ToolTable } from "@niwa-labs/harness";

export const DEEPSEEK_TOOLS: ToolTable = {
  bash: { category: "shell", target: ["command"] },
  shell: { category: "shell", target: ["command"] },
  exec: { category: "shell", target: ["command"] },
  run_command: { category: "shell", target: ["command"] },
  read: { category: "read", target: ["path", "file_path"] },
  read_file: { category: "read", target: ["path", "file_path"] },
  write: { category: "edit", target: ["path", "file_path"] },
  write_file: { category: "edit", target: ["path", "file_path"] },
  edit: { category: "edit", target: ["path", "file_path"] },
  edit_file: { category: "edit", target: ["path", "file_path"] },
  apply_patch: { category: "edit", target: ["path", "file_path"] },
  grep: { category: "search", target: ["pattern", "query"] },
  glob: { category: "search", target: ["pattern", "glob"] },
  search: { category: "search", target: ["query", "pattern"] },
  web_search: { category: "web", target: ["query"] },
  web_fetch: { category: "web", target: ["url"] },
  todo_write: { category: "plan" },
  todowrite: { category: "plan" },
  task: { category: "subagent", target: ["description", "prompt"] },
};

/** Translate a DeepSeek tool name, raw input, and optional ACP `kind` into Niwa's `ToolShape`. */
export function deepseekToolShape(name: string, input: unknown, acpKind?: string | null): ToolShape {
  const isMcp = (tool: string) => tool.startsWith("mcp__") || tool.includes("__");
  let shape = shapeOf(DEEPSEEK_TOOLS, name, input, isMcp);
  if (shape.category === "other") {
    const lowered = shapeOf(DEEPSEEK_TOOLS, name.toLowerCase(), input, isMcp);
    if (lowered.category !== "other") shape = lowered;
  }
  if (shape.category !== "other") return shape;
  const fallback = acpToolCategory(acpKind);
  return fallback === undefined ? shape : { ...shape, category: fallback };
}
