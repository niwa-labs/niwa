/**
 * Grok Build's built-in tools mapped onto Niwa's common tool categories and targets.
 */

import { shapeOf } from "@niwa-labs/harness";
import type { ToolShape, ToolTable } from "@niwa-labs/harness";

const GROK_TOOL_TABLE: ToolTable = {
  run_terminal_command: { category: "shell", target: ["command"] },
  bash: { category: "shell", target: ["command"] },
  shell: { category: "shell", target: ["command"] },
  read_file: { category: "read", target: ["path", "file_path"] },
  view_file: { category: "read", target: ["path", "file_path"] },
  view_image: { category: "read", target: ["path", "file_path"] },
  edit_file: { category: "edit", target: ["path", "file_path"] },
  create_file: { category: "edit", target: ["path", "file_path"] },
  write_file: { category: "edit", target: ["path", "file_path"] },
  delete_file: { category: "edit", target: ["path", "file_path"] },
  apply_patch: { category: "edit", target: ["path", "file_path"] },
  grep: { category: "search", target: ["pattern", "query"] },
  grep_search: { category: "search", target: ["pattern", "query"] },
  glob: { category: "search", target: ["pattern", "glob"] },
  list_dir: { category: "search", target: ["path", "dir"] },
  code_search: { category: "search", target: ["query", "pattern"] },
  web_search: { category: "web", target: ["query"] },
  web_fetch: { category: "web", target: ["url"] },
  x_search: { category: "web", target: ["query"] },
  x_keyword_search: { category: "web", target: ["query"] },
  x_semantic_search: { category: "web", target: ["query"] },
  todo_write: { category: "plan" },
  update_plan: { category: "plan" },
  task: { category: "subagent", target: ["description", "prompt"] },
  spawn_subagent: { category: "subagent", target: ["description", "prompt"] },
  use_tool: { category: "mcp", target: ["name", "tool_name"] },
  search_tool: { category: "mcp", target: ["query"] },
};

/** Translate a Grok Build tool name and raw input into Niwa's common `ToolShape`. */
export function grokToolShape(name: string, input: unknown): ToolShape {
  return shapeOf(
    GROK_TOOL_TABLE,
    name,
    input,
    (tool) => tool.startsWith("mcp__") || tool.includes("__"),
  );
}
