/**
 * `@niwa-labs/adapters`: harness statusline, Codex UiTree, hook, and shell encoders.
 *
 * Pure zero-Zod library safe for CLI fast paths (`./lite`), MCP servers, TUI, and external plugins.
 */

export * from "./lite.ts";
export type {
  EstimateSource,
  GlanceDoc,
  Item,
  Measure,
  ProgressBottleneck,
  ProgressNode,
  ProgressNodeState,
  ProgressSummary,
  ProgressUnit,
  ScopeHint,
  SectionDoc,
  Target,
} from "@niwa-labs/surface/contract";
