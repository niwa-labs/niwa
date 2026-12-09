/**
 * Map ACP's protocol-level `ToolKind` values onto Niwa's common `ToolCategory`.
 *
 * Returns `undefined` when ACP gives no specific category (`"think"`, `"other"`, or absent),
 * so a harness adapter can prefer its own tool table first and fall back to ACP's `kind`
 * without overriding specific tool classifications (like `plan`, `subagent`, or `mcp`).
 */

import type { ToolCategory } from "@niwa-labs/harness";

export function acpToolCategory(kind: string | null | undefined): ToolCategory | undefined {
  switch (kind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "search":
      return "search";
    case "execute":
      return "shell";
    case "fetch":
      return "web";
    case "switch_mode":
      return "plan";
    default:
      return undefined;
  }
}
