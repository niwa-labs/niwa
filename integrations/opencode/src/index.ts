/**
 * `@niwa-labs/opencode-plugin` — native OpenCode TUI & GUI integration for Niwa.
 */

export {
  createNiwaTuiController,
  createNiwaTuiPlugin,
  default as niwaTuiPlugin,
  type NiwaTuiController,
  type NiwaTuiPluginOptions,
  type NiwaTuiSnapshot,
  type OpenCodeTuiCleanup,
  type OpenCodeTuiContext,
  type OpenCodeTuiPlugin,
} from "./tui.ts";

export {
  SavedLinksStore,
  createNiwaGuiPlugin,
  default as niwaGuiPlugin,
  type NiwaGuiPanelView,
  type OpenCodeGuiContext,
  type OpenCodeGuiPlugin,
  type SavedNiwaLink,
} from "./gui.ts";

/** Recommended OpenCode MCP server configuration (`opencode.json`). */
export const OPENCODE_MCP_CONFIG = {
  mcp: {
    niwa: {
      type: "local",
      command: ["niwa", "mcp", "--profile", "gui"],
      enabled: true,
    },
  },
} as const;
