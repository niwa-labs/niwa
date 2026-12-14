/**
 * `@niwa-labs/ui`: trusted browser UI SDK for Niwa product screens and Cockpit.
 */

export * from "./types.ts";
export * from "./progress.tsx";
export * from "./components.tsx";
export * from "./hooks.tsx";
export {
  target,
  formatTarget,
  parseTarget,
  safeParseTarget,
  type Audience,
  type ChangeNotice,
  type DiscussDraftInput,
  type GlanceDoc,
  type Item,
  type Measure,
  type NiwaClient,
  type EstimateSource,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ProgressUnit,
  type ProgressBottleneck,
  type PageOptions,
  type PageResult,
  type Ref,
  type ResolvedScope,
  type ScopeHint,
  type ScreenLayout,
  type SectionDoc,
  type Severity,
  type Stamp,
  type Target,
  type EntityTarget,
  type ScreenTarget,
  type ViewTarget,
  type ClientErrorCode,
  type NiwaClientCallOptions,
  type ThemeInfo,
  type ViewerSummary,
} from "@niwa-labs/surface/contract";

export { NiwaMark, NiwaSpinner } from "@niwa-labs/ui-kit";
export { niwaFavicon, niwaSymbol, niwaFrame } from "@niwa-labs/surface/contract";
