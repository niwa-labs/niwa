import type { LaunchCapabilities } from "@niwa-labs/harness";

/**
 * What a Claude Code session takes at launch: a model, an effort level, and a working mode
 * (`ask` is `default`, `auto` is `auto`, `full` is `bypassPermissions`).
 */
export const CLAUDE_CODE_LAUNCH: LaunchCapabilities = {
  model: true,
  effort: ["low", "medium", "high", "xhigh", "max"],
  modes: ["ask", "auto", "full"],
};
