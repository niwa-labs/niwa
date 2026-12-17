/**
 * The reading of a transcript: what `session.read`, `session.search`, `history.list`, `history.read`,
 * and `history.search` do once the session is named, through the harness's reading side.
 * The transcript is never written into the journal.
 */

import { createHash } from "node:crypto";
import { z } from "zod";

import {
  ValidationError,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  previewText,
  sliceFieldUtf8,
} from "@niwa-labs/core";
import type { FieldChunk } from "@niwa-labs/core";
import { readWindow } from "@niwa-labs/digest";
import type { DigestMode, FileIndex, ReadField, ReadFullHint } from "@niwa-labs/digest";
import {
  LocatorSchema,
  failedCoverage,
  harnessId,
  requireAbility,
  sameLocatorPosition,
  sessionId,
  supports,
  unavailableCoverage,
} from "@niwa-labs/harness";
import type { Coverage, Harness, HarnessId, Locator, SessionId, SessionReading, SessionRecord } from "@niwa-labs/harness";

import { DEFAULT_FULL_LIMIT, DEFAULT_LIST_LIMIT, DEFAULT_READ_BUDGET, DEFAULT_READ_MAX_BYTES } from "./records.ts";
import type {
  DigestReadSchema,
  HistoryRangeEntry,
  HistoryRangeRef,
  HistoryRangeRole,
  HistoryReadRangeInput,
  HistoryReadRangeOutput,
  ReadLocators,
  SearchMatch,
  SearchQuery,
  SessionListing,
  SessionRecordSchema,
} from "./records.ts";
import { HistoryIndex } from "./index-db.ts";
import type { CrossSessionSearchInput, CrossSessionSearchOptions, CrossSessionSearchResult } from "./index-db.ts";
import { searchTranscript } from "./search.ts";

/** One installation as the reading needs it: the installation, and its reading side when it has one. */
export interface ReadingBinding {
  readonly instance: Harness;
  readonly reading?: SessionReading;
}

/** A group of reading bindings sharing the same physical storage root and format family. */
export interface StorageBindingGroup {
  readonly key: string;
  /** The single binding selected to physically scan disk (highest `supersetRank`). */
  readonly reader: ReadingBinding;
  /** The canonical installation id assigned to unmanaged sessions in this group (first by `localeCompare`). */
  readonly canonical: ReadingBinding;
  /** All readable bindings belonging to this storage group. */
  readonly bindings: readonly ReadingBinding[];
}

/**
 * Group readable bindings by canonical physical storage (`${format}:${root}`).
 * Bindings without `storageGroup()` stay isolated in their own group (`solo:${id}`).
 */
export function groupReadableBindings(bindings: readonly ReadingBinding[]): StorageBindingGroup[] {
  const byKey = new Map<string, ReadingBinding[]>();
  for (const binding of bindings) {
    if (binding.reading === undefined || !supports(binding.instance, "reading", "list")) continue;
    const sg = binding.reading.storageGroup?.();
    const key = sg === undefined ? `solo:${binding.instance.id}` : `${sg.format}:${sg.root}`;
    const bucket = byKey.get(key);
    if (bucket === undefined) byKey.set(key, [binding]);
    else bucket.push(binding);
  }
  const groups: StorageBindingGroup[] = [];
  for (const [key, members] of byKey) {
    const sortedById = [...members].sort((a, b) => a.instance.id.localeCompare(b.instance.id));
    const canonical = sortedById[0]!;
    let reader = canonical;
    let bestRank = canonical.reading?.storageGroup?.()?.supersetRank ?? 0;
    for (const member of sortedById.slice(1)) {
      const rank = member.reading?.storageGroup?.()?.supersetRank ?? 0;
      if (rank > bestRank) {
        bestRank = rank;
        reader = member;
      }
    }
    groups.push({ key, reader, canonical, bindings: sortedById });
  }
  return groups;
}

/**
 * What a read is given beside the session.
 */
export interface ReadQuery {
  readonly from?: string | undefined;
  readonly window?: { limit: number; before?: string | undefined } | undefined;
  readonly mode?: DigestMode | undefined;
  readonly limit?: number | undefined;
  readonly budget?: number | undefined;
  readonly locators?: ReadLocators | undefined;
  readonly sources?: boolean | undefined;
  readonly includeThinking?: boolean | undefined;
  readonly includeUnknown?: boolean | undefined;
  readonly files?: FileIndex | undefined;
  readonly atLocator?: string | undefined;
  readonly groupIndex?: number | undefined;
  readonly field?: ReadField | undefined;
  readonly offsetBytes?: number | undefined;
  readonly maxBytes?: number | undefined;
}

export type PublishedSessionRecord = z.output<typeof SessionRecordSchema>;

/** What a read answers with. */
export interface ReadAnswer {
  records?: PublishedSessionRecord[];
  coverage?: Coverage;
  page?: {
    hasEarlier: boolean;
    before?: string;
    hasLater?: boolean;
    nextLocator?: string;
  };
  omittedUnknown?: number;
  /** The window of a digest or a brief: its records are not given one by one. */
  digest?: z.output<typeof DigestReadSchema>;
  /** UTF-8 field chunk returned for `atLocator` chunked reads. */
  chunk?: FieldChunk;
}

function optionalCoverage(coverage: Coverage): { coverage?: Coverage } {
  return coverage.status === "not-scanned" ? {} : { coverage };
}

/**
 * Read the transcript of a session through the reading side of its harness.
 *
 * Mode dispatch:
 * - `atLocator` -> chunked UTF-8 field read;
 * - `window` (without digest/brief) or `mode: "full"` without `from` -> backward full window;
 * - `from` without `mode` or `from` + `mode: "full"` -> forward full page bounded by `limit` and `maxBytes`;
 * - bare `{ session }` or explicit `mode: "digest" | "brief"` -> honest byte-bounded digest/brief window.
 */
export async function readTranscript(binding: ReadingBinding | undefined, id: SessionId, input: ReadQuery): Promise<ReadAnswer> {
  if (input.from !== undefined && input.window !== undefined) {
    throw new ValidationError("from and window cannot be combined");
  }
  if (input.window !== undefined && input.mode !== undefined && input.mode !== "full") {
    throw new ValidationError("window reads records: it takes no digest or brief");
  }
  if (input.atLocator !== undefined && (input.from !== undefined || input.window !== undefined)) {
    throw new ValidationError("atLocator cannot be combined with from or window");
  }
  if (
    input.atLocator === undefined &&
    (input.field !== undefined || input.offsetBytes !== undefined || input.groupIndex !== undefined)
  ) {
    throw new ValidationError("field, offsetBytes, and groupIndex require atLocator");
  }

  if (binding === undefined || binding.reading === undefined) {
    return {
      ...(input.window !== undefined || input.mode === "full" || (input.from !== undefined && input.mode === undefined)
        ? { records: [] }
        : {}),
      coverage: unavailableCoverage(`harness "${id.harness}" has no reading side`),
      ...(input.window === undefined ? {} : { page: { hasEarlier: false } }),
    };
  }
  requireAbility(binding.instance, "reading", "read");

  if (input.atLocator !== undefined) {
    return await readFieldChunk(binding.reading, id, input);
  }
  if (input.window !== undefined) {
    return await readRecordWindow(binding.reading, id, input.window, input);
  }
  if (input.mode === "full") {
    if (input.from !== undefined) {
      return await readForwardRecords(binding.reading, id, input);
    }
    return await readRecordWindow(binding.reading, id, { limit: input.limit ?? DEFAULT_FULL_LIMIT }, input);
  }
  if (input.from !== undefined && input.mode === undefined) {
    return await readForwardRecords(binding.reading, id, input);
  }

  const mode: "digest" | "brief" = input.mode ?? "digest";
  return await readDigest(binding.reading, id, { ...input, mode });
}

/** Search the transcript of a session through the reading side of its harness; an installation that cannot read says so in the coverage. */
export async function searchSession(
  binding: ReadingBinding | undefined,
  id: SessionId,
  input: SearchQuery,
  actionName = "history.search",
  sessionRef?: unknown,
): Promise<{ matches: SearchMatch[]; hasMore?: true; nextCursor?: string; coverage?: Coverage }> {
  if (binding === undefined || binding.reading === undefined) {
    return { matches: [], coverage: unavailableCoverage(`harness "${id.harness}" has no reading side`) };
  }
  requireAbility(binding.instance, "reading", "read");
  return await searchTranscript(binding.reading, id, input, actionName, sessionRef);
}

const HistoryListCursorKeySchema = z.object({
  updatedAt: z.number().nullable(),
  harness: z.string().min(1),
  native: z.string().min(1),
});

function compareListingOrder(
  a: { readonly updatedAt?: number | null; readonly harness: string; readonly native: string },
  b: { readonly updatedAt?: number | null; readonly harness: string; readonly native: string },
): number {
  const aTime = a.updatedAt ?? -Infinity;
  const bTime = b.updatedAt ?? -Infinity;
  if (aTime !== bTime) return bTime - aTime;
  const byHarness = a.harness.localeCompare(b.harness);
  if (byHarness !== 0) return byHarness;
  return a.native.localeCompare(b.native);
}

/**
 * The sessions the reading sides list, newest first, deduplicating shared-home installations when
 * no explicit `harness` filter is passed. Scans storage groups in parallel and uses `index` when
 * provided to skip re-parsing unchanged files.
 */
export async function listSessions(
  bindings: readonly ReadingBinding[],
  input: {
    harness?: string | undefined;
    cwd?: string | undefined;
    since?: number | undefined;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
  index?: HistoryIndex,
): Promise<{
  sessions: SessionListing[];
  hasMore?: true;
  nextCursor?: string;
  unreadable?: Array<{ harness: HarnessId; reason: string }>;
}> {
  const filterHash = hashCursorFilter({
    harness: input.harness ?? null,
    cwd: input.cwd ?? null,
    since: input.since ?? null,
  });
  const cursorKey =
    input.cursor === undefined
      ? undefined
      : decodeCursor(input.cursor, {
          action: "history.list",
          filterHash,
          keySchema: HistoryListCursorKeySchema,
        }).key;

  const listed: SessionListing[] = [];
  const unreadable: Array<{ harness: HarnessId; reason: string }> = [];
  const sessionFilter =
    input.cwd === undefined && input.since === undefined
      ? undefined
      : {
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.since === undefined ? {} : { since: input.since as never }),
        };

  if (input.harness !== undefined) {
    const selected = bindings.filter(
      (binding) =>
        binding.instance.id === input.harness &&
        binding.reading !== undefined &&
        supports(binding.instance, "reading", "list"),
    );
    const scanned = await Promise.all(
      selected.map(async (binding) => {
        const items: SessionListing[] = [];
        try {
          if (index !== undefined) {
            const infos = await index.listForBinding(
              binding,
              {
                ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
                ...(input.since === undefined ? {} : { since: input.since }),
              },
              binding.instance.id,
            );
            for (const info of infos) {
              items.push({
                session: info.id,
                ...(info.title === undefined ? {} : { title: info.title }),
                ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
                ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
                ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt }),
                ...(info.parent === undefined ? {} : { parent: info.parent }),
                ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
              });
            }
          } else {
            for await (const info of binding.reading!.list(sessionFilter)) {
              if (input.since !== undefined && (info.updatedAt === undefined || info.updatedAt < input.since)) continue;
              items.push({
                session: info.id,
                ...(info.title === undefined ? {} : { title: info.title }),
                ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
                ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
                ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt }),
                ...(info.parent === undefined ? {} : { parent: info.parent }),
                ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
              });
            }
          }
          return { items, error: undefined };
        } catch (error) {
          return {
            items,
            error: { harness: binding.instance.id, reason: error instanceof Error ? error.message : String(error) },
          };
        }
      }),
    );
    for (const entry of scanned) {
      listed.push(...entry.items);
      if (entry.error !== undefined) unreadable.push(entry.error);
    }
  } else {
    const groups = groupReadableBindings(bindings);
    if (index !== undefined) {
      const scanned = await index.listStorageGroups(groups, {
        ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
        ...(input.since === undefined ? {} : { since: input.since }),
      });
      unreadable.push(...scanned.unreadable);
      for (const { group, items } of scanned.groups) {
        const seenNative = new Set<string>();
        for (const info of items) {
          if (seenNative.has(info.id.native)) continue;
          seenNative.add(info.id.native);
          listed.push({
            session: sessionId(group.canonical.instance.id, info.id.native),
            ...(info.title === undefined ? {} : { title: info.title }),
            ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
            ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
            ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt }),
            ...(info.parent === undefined ? {} : { parent: info.parent }),
            ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
          });
        }
      }
    } else {
      const scanned = await Promise.all(
        groups.map(async (group) => {
          const items: SessionListing[] = [];
          const seenNative = new Set<string>();
          try {
            for await (const info of group.reader.reading!.list(sessionFilter)) {
              if (input.since !== undefined && (info.updatedAt === undefined || info.updatedAt < input.since)) continue;
              if (seenNative.has(info.id.native)) continue;
              seenNative.add(info.id.native);
              items.push({
                session: sessionId(group.canonical.instance.id, info.id.native),
                ...(info.title === undefined ? {} : { title: info.title }),
                ...(info.cwd === undefined ? {} : { cwd: info.cwd }),
                ...(info.startedAt === undefined ? {} : { startedAt: info.startedAt }),
                ...(info.updatedAt === undefined ? {} : { updatedAt: info.updatedAt }),
                ...(info.parent === undefined ? {} : { parent: info.parent }),
                ...(info.isSubagent === undefined ? {} : { isSubagent: info.isSubagent }),
              });
            }
            return { items, error: undefined };
          } catch (error) {
            return {
              items,
              error: { harness: group.reader.instance.id, reason: error instanceof Error ? error.message : String(error) },
            };
          }
        }),
      );
      for (const entry of scanned) {
        listed.push(...entry.items);
        if (entry.error !== undefined) unreadable.push(entry.error);
      }
    }
  }

  listed.sort((a, b) =>
    compareListingOrder(
      { updatedAt: a.updatedAt ?? null, harness: a.session.harness, native: a.session.native },
      { updatedAt: b.updatedAt ?? null, harness: b.session.harness, native: b.session.native },
    ),
  );

  const afterCursor =
    cursorKey === undefined
      ? listed
      : listed.filter(
          (item) =>
            compareListingOrder(
              { updatedAt: item.updatedAt ?? null, harness: item.session.harness, native: item.session.native },
              cursorKey,
            ) > 0,
        );

  const limit = input.limit ?? DEFAULT_LIST_LIMIT;
  const page = afterCursor.slice(0, limit);
  const hasMore = afterCursor.length > limit;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({
          a: "history.list",
          f: filterHash,
          k: { updatedAt: last.updatedAt ?? null, harness: last.session.harness, native: last.session.native },
        })
      : undefined;

  return {
    sessions: page,
    ...(hasMore ? { hasMore: true as const } : {}),
    ...(nextCursor === undefined ? {} : { nextCursor }),
    ...(unreadable.length === 0 ? {} : { unreadable }),
  };
}

/**
 * Search across all readable sessions (or one harness installation when `input.harness` is set)
 * using the incremental SQLite FTS5 index merged with any healthy search accelerators.
 */
export async function searchSessions(
  bindings: readonly ReadingBinding[],
  input: CrossSessionSearchInput,
  options: CrossSessionSearchOptions & { readonly index?: HistoryIndex } = {},
): Promise<CrossSessionSearchResult & { readonly coverage?: Coverage }> {
  let groups: StorageBindingGroup[];
  if (input.harness !== undefined) {
    const binding = bindings.find((candidate) => candidate.instance.id === input.harness);
    if (
      binding === undefined ||
      binding.reading === undefined ||
      !supports(binding.instance, "reading", "list") ||
      !supports(binding.instance, "reading", "read")
    ) {
      return { matches: [], coverage: unavailableCoverage(`harness "${input.harness}" has no readable session history`) };
    }
    const sg = binding.reading.storageGroup?.();
    const key = sg === undefined ? `solo:${binding.instance.id}` : `${sg.format}:${sg.root}`;
    groups = [{ key, reader: binding, canonical: binding, bindings: [binding] }];
  } else {
    groups = groupReadableBindings(bindings).filter((group) => supports(group.reader.instance, "reading", "read"));
  }

  const owned = options.index === undefined ? new HistoryIndex(":memory:") : undefined;
  const index = options.index ?? owned!;
  try {
    return await index.searchCrossSession(groups, input, options);
  } finally {
    if (owned !== undefined) await owned.close();
  }
}

/** A window of a digest or a brief from `from`. */
async function readDigest(
  reading: SessionReading,
  id: SessionId,
  input: ReadQuery & { mode: "digest" | "brief" },
): Promise<ReadAnswer> {
  const from = input.from === undefined ? undefined : LocatorSchema.parse(input.from);
  try {
    const window = await readWindow(reading.read(id, from), {
      mode: input.mode,
      budget: input.budget ?? DEFAULT_READ_BUDGET,
      ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
      envelopeOverheadBytes: 128,
      ...(input.files === undefined ? {} : { files: input.files }),
      sources: input.sources ?? false,
      includeThinking: input.includeThinking ?? false,
      ...(reading.samePosition === undefined ? {} : { samePosition: (a, b) => reading.samePosition!(a, b) }),
    });
    if (window.view.mode === "full") throw new Error("a digest read gave every record");
    const coverage = await reading.coverage(id, from);
    const includeFiles = !(window.view.mode === "brief" && window.files.files.length === 0);
    return {
      ...optionalCoverage(coverage),
      digest: {
        view: window.view,
        next: window.next,
        upto: window.upto,
        ...(includeFiles ? { files: window.files } : {}),
        ...(window.filesReset ? { filesReset: true as const } : {}),
        omitted: window.omitted,
        restarted: window.restarted,
      },
    };
  } catch (error) {
    return { coverage: failedCoverage(error instanceof Error ? error.message : String(error)) };
  }
}

interface IndexedRawRecord {
  readonly record: SessionRecord;
  readonly groupIndex: number;
}

function defaultFieldOf(record: SessionRecord): ReadField {
  switch (record.kind) {
    case "user":
    case "assistant":
    case "thinking":
      return "text";
    case "tool-call":
      return "input";
    case "tool-result":
      return "output";
    case "compaction":
      return "summary";
    default:
      return "raw";
  }
}

function fieldContentOf(record: SessionRecord, field: ReadField): string {
  switch (field) {
    case "text":
      return record.kind === "user" || record.kind === "assistant" || record.kind === "thinking" ? record.text : "";
    case "input":
      if (record.kind !== "tool-call") return "";
      return typeof record.input === "string" ? record.input : (JSON.stringify(record.input ?? null) ?? "");
    case "output":
      if (record.kind !== "tool-result") return "";
      return typeof record.output === "string" ? record.output : (JSON.stringify(record.output ?? null) ?? "");
    case "summary":
      return record.kind === "compaction" ? record.summary : "";
    case "raw":
      if (record.kind === "unknown") {
        return typeof record.raw === "string" ? record.raw : (JSON.stringify(record.raw ?? null) ?? "");
      }
      return JSON.stringify(record) ?? "";
  }
}

/** Read one UTF-8 chunk of a specific record field addressed by `atLocator` + `groupIndex`. */
async function readFieldChunk(reading: SessionReading, id: SessionId, input: ReadQuery): Promise<ReadAnswer> {
  const atLocator = LocatorSchema.parse(input.atLocator);
  const wantGroupIndex = input.groupIndex ?? 0;
  const offsetBytes = input.offsetBytes ?? 0;
  const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  try {
    if (input.field === "raw") {
      const rawValue = await reading.raw(id, atLocator);
      const content = typeof rawValue === "string" ? rawValue : (JSON.stringify(rawValue ?? null) ?? "");
      const chunk = sliceFieldUtf8({ field: "raw", content, offsetBytes, maxBytes });
      const coverage = await reading.coverage(id);
      return { chunk, ...optionalCoverage(coverage) };
    }

    let seenInGroup = 0;
    let found: SessionRecord | undefined;
    for await (const record of reading.read(id)) {
      if (sameLocatorPosition(reading, record.locator, atLocator)) {
        if (seenInGroup === wantGroupIndex) {
          found = record;
          break;
        }
        seenInGroup += 1;
      } else if (seenInGroup > 0) {
        break;
      }
    }
    const coverage = await reading.coverage(id);
    if (found === undefined) {
      return { coverage: failedCoverage("no record found at the requested atLocator and groupIndex") };
    }
    const field = input.field ?? defaultFieldOf(found);
    const content = fieldContentOf(found, field);
    const chunk = sliceFieldUtf8({ field, content, offsetBytes, maxBytes });
    return { chunk, ...optionalCoverage(coverage) };
  } catch (error) {
    return { coverage: failedCoverage(error instanceof Error ? error.message : String(error)) };
  }
}

/** Clean noise from a raw transcript record (`incomplete: false`, empty `inserted: []`, unknown `raw`). */
function sanitizeRecord(record: SessionRecord): PublishedSessionRecord {
  const base: Record<string, unknown> = { ...record };
  if (record.kind === "unknown") delete base["raw"];
  if (base["incomplete"] === false) delete base["incomplete"];
  if (record.kind === "user" && Array.isArray(record.inserted) && record.inserted.length === 0) {
    delete base["inserted"];
  }
  return base as PublishedSessionRecord;
}

/** Shrink an oversized single record so it fits within `maxBytes` while always preserving `locator`, `groupIndex`, and `readFull`. */
function truncateOversizedRecord(item: IndexedRawRecord, maxBytes: number): PublishedSessionRecord {
  const sanitized = sanitizeRecord(item.record);
  if (Buffer.byteLength(JSON.stringify(sanitized), "utf8") <= maxBytes) return sanitized;

  const field = defaultFieldOf(item.record);
  const fullContent = fieldContentOf(item.record, field);
  const totalBytes = Buffer.byteLength(fullContent, "utf8");
  const readFull: ReadFullHint = {
    atLocator: item.record.locator,
    ...(item.groupIndex > 0 ? { groupIndex: item.groupIndex } : {}),
    field,
    offsetBytes: 0,
  };

  for (const maxChars of [240, 120, 60, 24, 0]) {
    const preview = previewText(fullContent, maxChars).text;
    const candidate: Record<string, unknown> = {
      ...sanitized,
      locator: item.record.locator,
      ...(item.groupIndex > 0 ? { groupIndex: item.groupIndex } : {}),
      truncated: true as const,
      totalBytes,
      readFull,
    };
    if (field === "text" && (item.record.kind === "user" || item.record.kind === "assistant" || item.record.kind === "thinking")) {
      candidate["text"] = preview;
      if (item.record.kind === "user") delete candidate["inserted"];
    } else if (field === "input" && item.record.kind === "tool-call") {
      candidate["input"] = preview;
    } else if (field === "output" && item.record.kind === "tool-result") {
      candidate["output"] = preview;
    } else if (field === "summary" && item.record.kind === "compaction") {
      candidate["summary"] = preview;
    } else if (item.record.kind === "checklist") {
      candidate["items"] = [];
    }
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= maxBytes || maxChars === 0) {
      return candidate as PublishedSessionRecord;
    }
  }
  return sanitized;
}

/** Apply `locators: "edges" | "all" | "none"` policy while always preserving locators on truncated records. */
function applyLocatorPolicy(records: PublishedSessionRecord[], policy: ReadLocators): PublishedSessionRecord[] {
  if (policy === "all" || records.length === 0) return records;
  return records.map((record, index) => {
    const isEdge = index === 0 || index === records.length - 1;
    const keep = record.truncated === true || (policy === "edges" && isEdge);
    if (keep) return record;
    const { locator: _locator, ...rest } = record;
    return rest as PublishedSessionRecord;
  });
}

function shouldKeepRecord(record: SessionRecord, includeUnknown: boolean, includeThinking: boolean): boolean {
  if (record.kind === "unknown" && !includeUnknown) return false;
  if (record.kind === "thinking" && !includeThinking) return false;
  return true;
}

/**
 * Forward full read after `from`, bounded by `limit` (default 20) and `maxBytes` (default 16 KiB).
 */
async function readForwardRecords(reading: SessionReading, id: SessionId, input: ReadQuery): Promise<ReadAnswer> {
  const from = input.from === undefined ? undefined : LocatorSchema.parse(input.from);
  const limit = input.limit ?? DEFAULT_FULL_LIMIT;
  const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  const includeUnknown = input.includeUnknown ?? false;
  const includeThinking = input.includeThinking ?? true;
  const locatorPolicy = input.locators ?? "edges";

  const taken: Array<{ item: IndexedRawRecord; published: PublishedSessionRecord }> = [];
  let hasLater = false;
  let omittedUnknown = 0;
  let lastLocator: Locator | undefined;
  let groupIndex = 0;
  let totalBytes = 256; // envelope overhead reserve

  let coverage: Coverage;
  try {
    for await (const record of reading.read(id, from)) {
      if (lastLocator !== undefined && sameLocatorPosition(reading, lastLocator, record.locator)) {
        groupIndex += 1;
      } else {
        lastLocator = record.locator;
        groupIndex = 0;
      }

      if (!shouldKeepRecord(record, includeUnknown, includeThinking)) {
        if (record.kind === "unknown") omittedUnknown += 1;
        continue;
      }

      const item: IndexedRawRecord = { record, groupIndex };
      if (taken.length >= limit) {
        // Keep records sharing the same locator as the last taken record so a locator group is never split.
        const tailLocator = taken[taken.length - 1]!.item.record.locator;
        if (!sameLocatorPosition(reading, tailLocator, record.locator)) {
          hasLater = true;
          break;
        }
      }

      const sanitized = sanitizeRecord(record);
      const recBytes = Buffer.byteLength(JSON.stringify(sanitized), "utf8") + 1;
      if (taken.length > 0 && totalBytes + recBytes > maxBytes) {
        const tailLocator = taken[taken.length - 1]!.item.record.locator;
        if (!sameLocatorPosition(reading, tailLocator, record.locator)) {
          hasLater = true;
          break;
        }
      }

      const published = taken.length === 0 && totalBytes + recBytes > maxBytes
        ? truncateOversizedRecord(item, Math.max(512, maxBytes - 256))
        : sanitized;
      taken.push({ item, published });
      totalBytes += Buffer.byteLength(JSON.stringify(published), "utf8") + 1;
    }
    coverage = await reading.coverage(id, from);
  } catch (error) {
    coverage = failedCoverage(error instanceof Error ? error.message : String(error));
  }

  const nextLocator = hasLater ? taken[taken.length - 1]?.item.record.locator : undefined;
  const records = applyLocatorPolicy(
    taken.map((entry) => entry.published),
    locatorPolicy,
  );
  return {
    records,
    ...optionalCoverage(coverage),
    page: {
      hasEarlier: from !== undefined,
      hasLater,
      ...(nextLocator === undefined ? {} : { nextLocator }),
    },
    ...(omittedUnknown > 0 ? { omittedUnknown } : {}),
  };
}

/**
 * Retain only the records of the requested backward window while scanning in the harness's order.
 *
 * A page never splits the records of one locator: the next page goes back from the locator of the
 * page's first record, so a record left out of this page by a split would be unreachable from the
 * next.
 */
async function readRecordWindow(
  reading: SessionReading,
  id: SessionId,
  { limit, before }: { limit: number; before?: string },
  input: ReadQuery,
): Promise<ReadAnswer> {
  const maxBytes = input.maxBytes ?? DEFAULT_READ_MAX_BYTES;
  const includeUnknown = input.includeUnknown ?? false;
  const includeThinking = input.includeThinking ?? true;
  const locatorPolicy = input.locators ?? "edges";
  const beforeLocator = before === undefined ? undefined : LocatorSchema.parse(before);

  const retained: IndexedRawRecord[] = [];
  let hasEarlier = false;
  let found = beforeLocator === undefined;
  let omittedUnknown = 0;
  let lastLocator: Locator | undefined;
  let groupIndex = 0;
  let coverage: Coverage;

  try {
    for await (const record of reading.read(id)) {
      if (beforeLocator !== undefined && sameLocatorPosition(reading, record.locator, beforeLocator)) {
        found = true;
        break;
      }
      if (lastLocator !== undefined && sameLocatorPosition(reading, lastLocator, record.locator)) {
        groupIndex += 1;
      } else {
        lastLocator = record.locator;
        groupIndex = 0;
      }

      if (!shouldKeepRecord(record, includeUnknown, includeThinking)) {
        if (record.kind === "unknown") omittedUnknown += 1;
        continue;
      }

      retained.push({ record, groupIndex });
      // Drop the oldest record once over limit, unless the next shares its locator.
      while (
        retained.length > limit &&
        !sameLocatorPosition(reading, retained[0]!.record.locator, retained[1]!.record.locator)
      ) {
        retained.shift();
        hasEarlier = true;
      }
    }
    coverage = await reading.coverage(id);
  } catch (error) {
    coverage = failedCoverage(error instanceof Error ? error.message : String(error));
  }

  if (!found) {
    if (coverage.status !== "failed" && coverage.status !== "unavailable") {
      coverage = failedCoverage("before locator was not found in the current transcript");
    }
    return { records: [], ...optionalCoverage(coverage), page: { hasEarlier: false } };
  }

  // Enforce `maxBytes` by trimming oldest whole locator groups from the front.
  let published = retained.map((item) => sanitizeRecord(item.record));
  let startIdx = 0;
  const envelopeBudget = Math.max(512, maxBytes - 256);
  while (startIdx < retained.length) {
    const slice = published.slice(startIdx);
    if (Buffer.byteLength(JSON.stringify(slice), "utf8") <= envelopeBudget) break;
    // Find end of the oldest locator group starting at startIdx.
    let groupEnd = startIdx + 1;
    while (
      groupEnd < retained.length &&
      sameLocatorPosition(reading, retained[startIdx]!.record.locator, retained[groupEnd]!.record.locator)
    ) {
      groupEnd += 1;
    }
    if (groupEnd >= retained.length) {
      // Only one locator group remains and it still exceeds maxBytes: truncate oversized record(s) in it.
      const remaining = retained.slice(startIdx);
      const perRecordBudget = Math.max(512, Math.floor(envelopeBudget / remaining.length));
      published = remaining.map((item) => truncateOversizedRecord(item, perRecordBudget));
      retained.splice(0, startIdx);
      startIdx = 0;
      break;
    }
    startIdx = groupEnd;
    hasEarlier = true;
  }

  const finalRetained = startIdx > 0 ? retained.slice(startIdx) : retained;
  const finalPublished = startIdx > 0 ? published.slice(startIdx) : published;
  const firstLocator = finalRetained[0]?.record.locator;
  const records = applyLocatorPolicy(finalPublished, locatorPolicy);

  return {
    records,
    ...optionalCoverage(coverage),
    page: {
      hasEarlier,
      ...(hasEarlier && firstLocator !== undefined ? { before: firstLocator } : {}),
    },
    ...(omittedUnknown > 0 ? { omittedUnknown } : {}),
  };
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function clampRangeReason(reason: string): string {
  const cleaned = reason.replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return "transcript range could not be verified";
  return cleaned.length <= 240 ? cleaned : cleaned.slice(0, 240).trim();
}

/** Resolve `{ harness, native }` or `"<harness> <native>"` to a `SessionId`. */
export function resolveRangeRef(ref: HistoryRangeRef): SessionId {
  if (typeof ref !== "string") return ref;
  const space = ref.indexOf(" ");
  if (space <= 0 || space === ref.length - 1) {
    throw new ValidationError('ref must be { harness, native } or "<harness> <native>"');
  }
  const harness = ref.slice(0, space);
  const native = ref.slice(space + 1);
  if (/\s/.test(harness) || native.trim().length === 0) {
    throw new ValidationError('ref must be { harness, native } or "<harness> <native>"');
  }
  return sessionId(harnessId(harness), native);
}

function rangeRoleOf(kind: SessionRecord["kind"]): HistoryRangeRole {
  switch (kind) {
    case "user":
      return "user";
    case "assistant":
    case "thinking":
      return "assistant";
    case "tool-call":
    case "tool-result":
      return "tool";
    case "compaction":
    case "checklist":
    case "permission":
    case "nested":
      return "system";
    case "unknown":
      return "unknown";
  }
}

function canonicalEntryText(record: SessionRecord): string {
  switch (record.kind) {
    case "user":
    case "assistant":
    case "thinking":
      return record.text;
    case "tool-call": {
      const serialized =
        typeof record.input === "string" ? record.input : (JSON.stringify(record.input ?? null) ?? "");
      return `${record.name}: ${serialized}`;
    }
    case "tool-result":
      return typeof record.output === "string" ? record.output : (JSON.stringify(record.output ?? null) ?? "");
    case "compaction":
      return record.summary;
    case "checklist":
      return JSON.stringify(record.items) ?? "[]";
    case "permission":
      return record.tool === undefined ? record.outcome : `${record.tool}: ${record.outcome}`;
    case "nested":
      return `${record.child.harness} ${record.child.native}`;
    case "unknown":
      return "";
  }
}

interface NormalizedRangeEntry {
  readonly stableId: string;
  readonly ord: number;
  readonly role: HistoryRangeRole;
  readonly kind: SessionRecord["kind"];
  readonly locator: Locator;
  readonly groupIndex: number;
  readonly at: number | null;
  readonly text: string;
  readonly byteLength: number;
  readonly digest: string;
  readonly complete: boolean;
}

function rollingPrefixDigest(entries: readonly NormalizedRangeEntry[], count: number): string {
  const limit = Math.max(0, Math.min(count, entries.length));
  if (limit === 0) return EMPTY_SHA256;
  const hash = createHash("sha256");
  for (let i = 0; i < limit; i += 1) {
    const e = entries[i]!;
    hash.update(JSON.stringify([e.ord, e.stableId, e.kind, e.complete, e.digest]));
    hash.update("\n");
  }
  return hash.digest("hex");
}

function isUtf8Boundary(buf: Uint8Array, offset: number): boolean {
  if (offset === 0 || offset === buf.byteLength) return true;
  if (offset < 0 || offset > buf.byteLength) return false;
  return (buf[offset]! & 0xc0) !== 0x80;
}

const RangeCursorKeySchema = z.object({
  nextOrd: z.int().nonnegative(),
  through: z.int().nonnegative(),
  incarnation: z.string().min(1),
});

/**
 * Read a deterministic, digest-anchored ordinal range `[after, through)` or single-entry UTF-8
 * byte slice `[startByte, endByte)` of a session transcript without modifying `history.read`.
 */
export async function readTranscriptRange(
  binding: ReadingBinding | undefined,
  id: SessionId,
  rawInput: Partial<HistoryReadRangeInput> & Pick<HistoryReadRangeInput, "ref">,
): Promise<HistoryReadRangeOutput> {
  const after = rawInput.after ?? 0;
  const limit = rawInput.limit ?? 50;
  const maxBytes = rawInput.maxBytes ?? 32_768;
  const includeThinking = rawInput.includeThinking ?? false;
  const includeUnknown = rawInput.includeUnknown ?? false;

  if (rawInput.entryOrd === undefined && (rawInput.startByte !== undefined || rawInput.endByte !== undefined)) {
    throw new ValidationError("startByte and endByte require entryOrd");
  }
  if (rawInput.entryOrd !== undefined && rawInput.cursor !== undefined) {
    throw new ValidationError("entryOrd cannot be combined with cursor");
  }
  if (rawInput.startByte !== undefined && rawInput.endByte !== undefined && rawInput.endByte <= rawInput.startByte) {
    throw new ValidationError("endByte must be strictly greater than startByte");
  }
  if (rawInput.through !== undefined && rawInput.through < after) {
    throw new ValidationError("through must be greater than or equal to after");
  }

  if (binding === undefined || binding.reading === undefined) {
    const reason = `harness "${id.harness}" has no reading side`;
    return {
      incarnation: "unavailable",
      after,
      through: 0,
      totalEntries: 0,
      afterDigest: EMPTY_SHA256,
      prefixDigest: EMPTY_SHA256,
      quality: "limited",
      reason,
      coverage: unavailableCoverage(reason),
      entries: [],
    };
  }
  requireAbility(binding.instance, "reading", "read");

  const normalized: NormalizedRangeEntry[] = [];
  let lastLocator: Locator | undefined;
  let groupIndex = 0;
  let coverage: Coverage;
  let readFailedReason: string | undefined;

  try {
    for await (const record of binding.reading.read(id)) {
      if (lastLocator !== undefined && sameLocatorPosition(binding.reading, lastLocator, record.locator)) {
        groupIndex += 1;
      } else {
        lastLocator = record.locator;
        groupIndex = 0;
      }
      if (!shouldKeepRecord(record, includeUnknown, includeThinking)) continue;

      const text = canonicalEntryText(record);
      const byteLength = Buffer.byteLength(text, "utf8");
      const ord = normalized.length;
      const stableId = `rec_${sha256Hex(JSON.stringify([id.harness, id.native, record.locator, groupIndex, record.kind])).slice(0, 20)}`;
      normalized.push({
        stableId,
        ord,
        role: rangeRoleOf(record.kind),
        kind: record.kind,
        locator: record.locator,
        groupIndex,
        at: record.at ?? null,
        text,
        byteLength,
        digest: sha256Hex(text),
        complete: record.incomplete !== true,
      });
    }
    coverage = await binding.reading.coverage(id);
  } catch (error) {
    readFailedReason = error instanceof Error ? error.message : String(error);
    coverage = failedCoverage(readFailedReason);
  }

  const totalEntries = normalized.length;
  const incarnation =
    totalEntries === 0
      ? readFailedReason !== undefined
        ? "unavailable"
        : `inc_${sha256Hex(JSON.stringify([id.harness, id.native, "empty"])).slice(0, 24)}`
      : `inc_${sha256Hex(JSON.stringify([id.harness, id.native, normalized[0]!.stableId, normalized[0]!.kind, normalized[0]!.digest])).slice(0, 24)}`;

  let completeThrough = 0;
  while (completeThrough < totalEntries && normalized[completeThrough]!.complete) {
    completeThrough += 1;
  }

  let quality: "verified" | "limited" = "verified";
  let reason: string | undefined;
  let incarnationChanged: boolean | undefined;

  if (coverage.status === "failed" || coverage.status === "unavailable") {
    quality = "limited";
    reason = clampRangeReason(coverage.reason);
  }
  if (rawInput.incarnation !== undefined && rawInput.incarnation !== incarnation) {
    incarnationChanged = true;
    quality = "limited";
    reason ??= "transcript incarnation changed";
  }

  const filterHash = hashCursorFilter({
    harness: id.harness,
    native: id.native,
    after,
    through: rawInput.through ?? null,
    incarnation: rawInput.incarnation ?? null,
    includeThinking,
    includeUnknown,
  });

  // Single-entry UTF-8 byte-slice verification mode.
  if (rawInput.entryOrd !== undefined) {
    const entry = normalized[rawInput.entryOrd];
    const snapshotThrough = rawInput.through !== undefined ? Math.min(rawInput.through, totalEntries) : completeThrough;
    const afterDigest = rollingPrefixDigest(normalized, Math.min(after, totalEntries));
    const prefixDigest = rollingPrefixDigest(normalized, snapshotThrough);
    if (entry === undefined) {
      return {
        incarnation,
        ...(incarnationChanged ? { incarnationChanged } : {}),
        after,
        through: snapshotThrough,
        totalEntries,
        afterDigest,
        prefixDigest,
        quality: "limited",
        reason: reason ?? "requested entry ordinal is out of bounds",
        ...optionalCoverage(coverage),
        entries: [],
      };
    }
    const buf = Buffer.from(entry.text, "utf8");
    const totalBytes = buf.byteLength;
    const startByte = rawInput.startByte ?? 0;
    const requestedEnd = rawInput.endByte ?? totalBytes;
    if (totalBytes === 0 && startByte === 0 && rawInput.endByte === undefined) {
      return {
        incarnation,
        ...(incarnationChanged ? { incarnationChanged } : {}),
        after,
        through: snapshotThrough,
        totalEntries,
        afterDigest,
        prefixDigest,
        quality,
        ...(reason === undefined ? {} : { reason }),
        ...optionalCoverage(coverage),
        entries: [{ ...entry }],
      };
    }
    if (startByte < 0 || startByte >= totalBytes || requestedEnd > totalBytes || requestedEnd <= startByte) {
      return {
        incarnation,
        ...(incarnationChanged ? { incarnationChanged } : {}),
        after,
        through: snapshotThrough,
        totalEntries,
        afterDigest,
        prefixDigest,
        quality: "limited",
        reason: reason ?? "requested byte range is out of bounds",
        ...optionalCoverage(coverage),
        entries: [],
      };
    }
    if (!isUtf8Boundary(buf, startByte) || !isUtf8Boundary(buf, requestedEnd)) {
      return {
        incarnation,
        ...(incarnationChanged ? { incarnationChanged } : {}),
        after,
        through: snapshotThrough,
        totalEntries,
        afterDigest,
        prefixDigest,
        quality: "limited",
        reason: reason ?? "byte offsets fall inside a multi-byte UTF-8 character",
        ...optionalCoverage(coverage),
        entries: [],
      };
    }

    let actualEnd = requestedEnd;
    let truncated = false;
    if (requestedEnd - startByte > maxBytes) {
      truncated = true;
      actualEnd = startByte + maxBytes;
      while (actualEnd > startByte && !isUtf8Boundary(buf, actualEnd)) {
        actualEnd -= 1;
      }
      if (actualEnd <= startByte) {
        return {
          incarnation,
          ...(incarnationChanged ? { incarnationChanged } : {}),
          after,
          through: snapshotThrough,
          totalEntries,
          afterDigest,
          prefixDigest,
          quality: "limited",
          reason: reason ?? "maxBytes is too small for the UTF-8 character at startByte",
          ...optionalCoverage(coverage),
          entries: [],
        };
      }
    }
    const sliceBuf = buf.subarray(startByte, actualEnd);
    const slicedEntry: HistoryRangeEntry = {
      ...entry,
      text: sliceBuf.toString("utf8"),
      slice: {
        startByte,
        endByte: actualEnd,
        totalBytes,
        digest: sha256Hex(sliceBuf),
      },
      ...(truncated
        ? {
            truncated: true as const,
            totalBytes,
            readHint: `history.readRange({ ref: ${JSON.stringify(`${id.harness} ${id.native}`)}, entryOrd: ${String(entry.ord)}, startByte: ${String(actualEnd)}, endByte: ${String(requestedEnd)} })`,
          }
        : {}),
    };
    return {
      incarnation,
      ...(incarnationChanged ? { incarnationChanged } : {}),
      after,
      through: snapshotThrough,
      totalEntries,
      afterDigest,
      prefixDigest,
      quality,
      ...(reason === undefined ? {} : { reason }),
      ...optionalCoverage(coverage),
      entries: [slicedEntry],
    };
  }

  // Range snapshot mode `[startOrd, snapshotThrough)`.
  let startOrd = after;
  let snapshotThrough = rawInput.through ?? completeThrough;

  if (rawInput.cursor !== undefined) {
    const cursorKey = decodeCursor(rawInput.cursor, {
      action: "history.readRange",
      filterHash,
      keySchema: RangeCursorKeySchema,
    }).key;
    startOrd = cursorKey.nextOrd;
    snapshotThrough = cursorKey.through;
    if (cursorKey.incarnation !== incarnation) {
      incarnationChanged = true;
      quality = "limited";
      reason ??= "transcript incarnation changed during pagination";
    }
  }

  if (snapshotThrough > totalEntries) {
    snapshotThrough = totalEntries;
    quality = "limited";
    reason ??= "requested range exceeds available transcript entries";
  }
  if (after > totalEntries) {
    quality = "limited";
    reason ??= "requested after ordinal exceeds available transcript entries";
  }

  const afterDigest = rollingPrefixDigest(normalized, Math.min(after, totalEntries));
  const prefixDigest = rollingPrefixDigest(normalized, snapshotThrough);

  const entries: HistoryRangeEntry[] = [];
  let usedBytes = 0;
  let nextOrd = startOrd;

  for (let ord = startOrd; ord < snapshotThrough && entries.length < limit; ord += 1) {
    const item = normalized[ord]!;
    if (entries.length > 0 && usedBytes + item.byteLength > maxBytes) {
      break;
    }
    if (entries.length === 0 && item.byteLength > maxBytes) {
      const chunk = sliceFieldUtf8({ field: "text", content: item.text, offsetBytes: 0, maxBytes });
      const nextByte = chunk.nextOffsetBytes ?? Buffer.byteLength(chunk.text, "utf8");
      entries.push({
        ...item,
        text: chunk.text,
        truncated: true as const,
        totalBytes: item.byteLength,
        readHint: `history.readRange({ ref: ${JSON.stringify(`${id.harness} ${id.native}`)}, entryOrd: ${String(item.ord)}, startByte: ${String(nextByte)}, endByte: ${String(item.byteLength)} })`,
      });
      usedBytes += Buffer.byteLength(chunk.text, "utf8");
      nextOrd = ord + 1;
      break;
    }
    entries.push({ ...item });
    usedBytes += item.byteLength;
    nextOrd = ord + 1;
  }

  const hasMore = nextOrd < snapshotThrough;
  const nextCursor = hasMore
    ? encodeCursor({
        a: "history.readRange",
        f: filterHash,
        k: { nextOrd, through: snapshotThrough, incarnation },
      })
    : undefined;

  return {
    incarnation,
    ...(incarnationChanged ? { incarnationChanged } : {}),
    after,
    through: snapshotThrough,
    totalEntries,
    afterDigest,
    prefixDigest,
    quality,
    ...(reason === undefined ? {} : { reason }),
    ...optionalCoverage(coverage),
    entries,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}
