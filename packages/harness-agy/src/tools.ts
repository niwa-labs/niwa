import { shapeOf } from "@niwa-labs/harness";
import type { ToolShape, ToolTable } from "@niwa-labs/harness";

const AGY_TOOL_TABLE: ToolTable = {
  run_command: { category: "shell", target: ["CommandLine", "command"] },
  manage_task: { category: "shell", target: ["Action", "TaskId"] },
  read_file: { category: "read", target: ["Path", "path", "file_path"] },
  read_resource: { category: "read", target: ["Uri", "uri"] },
  edit_file: { category: "edit", target: ["Path", "path", "file_path"] },
  write_file: { category: "edit", target: ["Path", "path", "file_path"] },
  search_web: { category: "web", target: ["query"] },
  update_steps: { category: "plan" },
  exit_plan_mode: { category: "plan" },
  ask_question: { category: "plan" },
  invoke_subagent: { category: "subagent", target: ["Role", "TypeName", "Prompt"] },
  define_subagent: { category: "subagent", target: ["Name"] },
  manage_subagents: { category: "subagent", target: ["Action"] },
  send_message: { category: "subagent", target: ["Recipient"] },
  run_workflow: { category: "subagent", target: ["Description", "ScriptPath"] },
  swarm: { category: "subagent", target: ["action", "name", "title"] },
  read_board: { category: "subagent" },
  post_message: { category: "subagent" },
  swarm_wait: { category: "subagent" },
  schedule: { category: "other", target: ["CronExpression", "Prompt"] },
  call_mcp_tool: { category: "mcp", target: ["ToolName", "ServerName"] },
  list_resources: { category: "mcp", target: ["ServerName"] },
};

export function agyToolShape(name: string, input: unknown): ToolShape {
  return shapeOf(AGY_TOOL_TABLE, name, input, (tool) => tool.includes("__"));
}
