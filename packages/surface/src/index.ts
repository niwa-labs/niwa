/**
 * `@niwa-labs/surface`: the surface engine plugin, built-in views, text encoders,
 * registry, source runtime, cache, scope resolution, and canonical contracts.
 */

export * from "./contract.ts";
export { BUILTIN_VIEW_IDS, BUILTIN_VIEWS, DEFAULT_PLACEMENTS, type BuiltinViewId } from "./views.ts";
export {
  boundedAsciiBar,
  brailleToolBar,
  compactProgressBar,
  displayWidth,
  encodeAgentCompact,
  encodeProgressHuman,
  escapeForMarkdown,
  escapeForStarship,
  escapeForTerminal,
  escapeForTmux,
  escapeForZsh,
  forecastPrefillBar,
  formatGlance,
  formatMeasure,
  formatRelativeTime,
  phaseSegmentedBar,
  truncateToWidth,
  type BrailleToolBarOptions,
  type CompactBarOptions,
  type EncodeAgentCompactOptions,
  type EncodeProgressHumanOptions,
  type FormatGlanceOptions,
  type PhaseCounts,
  type PhaseSegmentedBarOptions,
  type TextFormat,
} from "./encoders.ts";
export {
  buildSurfaceRegistry,
  SurfaceConfigError,
  type RegisteredRecordRenderer,
  type RegisteredRelated,
  type RegisteredScreen,
  type RegisteredSlice,
  type SurfaceRegistry,
} from "./registry.ts";
export {
  DEFAULT_CACHE_CONFIG,
  DerivedDocCache,
  type CachedDocEntry,
  type DerivedCacheConfig,
} from "./cache.ts";
export {
  localHourAt,
  maxAudienceFor,
  principalOfCaller,
  resolveAudience,
  resolveScope,
  scopeCacheKey,
} from "./scope.ts";
export {
  canonicalKeyId,
  DEFAULT_COALESCE_MS,
  MAX_DIRTY_KEYS_BEFORE_RESET,
  SourceManager,
  type PartitionStatus,
  type PartitionView,
  type SourceRuntimeClock,
  type SourceRuntimeOptions,
} from "./source-runtime.ts";
export { surfaces, type SurfaceEngineInternalOptions } from "./engine.ts";
