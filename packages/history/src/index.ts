// The history entry: reading the transcript of a session through its harness's reading side — read, search and coverage.
// The schemas of what these are given and answer with are in `@niwa-labs/history/records`.

export { describeCoverage, isEmpty } from "./coverage.ts";
export { matchText, matchTextDetailed, recordText, searchReadField, searchReadHint, searchRecords, searchTranscript } from "./search.ts";
export { groupReadableBindings, listSessions, readTranscript, readTranscriptRange, resolveRangeRef, searchSession, searchSessions } from "./read.ts";
export type { PublishedSessionRecord, ReadAnswer, ReadQuery, ReadingBinding, StorageBindingGroup } from "./read.ts";
export { HistoryIndex, acquireHistoryIndex, buildFtsMatchQuery, cacheKeyOfBinding, descriptorOfGroup } from "./index-db.ts";
export type {
  CrossSessionAttribution,
  CrossSessionMatch,
  CrossSessionSearchInput,
  CrossSessionSearchOptions,
  CrossSessionSearchResult,
  HistoryIndexStats,
} from "./index-db.ts";
export type {
  HistoryRangeEntry,
  HistoryRangeRef,
  HistoryRangeRole,
  HistoryRangeSlice,
  HistoryReadRangeInput,
  HistoryReadRangeOutput,
  SearchMatch,
  SearchQuery,
  SessionListing,
} from "./records.ts";
export { history } from "./plugin.ts";
export type { HistoryOptions } from "./plugin.ts";
export { HISTORY_MIGRATIONS, HistoryStore, historyOwnedSessionsTable, historyWatchesTable } from "./store.ts";
export type { WatchStanding } from "./store.ts";
export { DEFAULT_WATCH_TIMING, SYSTEM_CLOCK, watchSession } from "./watch.ts";
export type { Progress, WatchClock, WatchEvent, WatchOptions, WatchTiming } from "./watch.ts";
export { createHistorySurface, historyUiModule } from "./surface.ts";
export type {
  HistoryAcceleratorHealth,
  HistoryIndexSafeRow,
  HistoryIndexSurfaceRow,
  HistorySurfaceDeps,
} from "./surface.ts";
