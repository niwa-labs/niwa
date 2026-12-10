/**
 * Helpers for host observation actions (`niwa.records.read`, `niwa.records.search`,
 * `niwa.trace`, `niwa.causes`), record summarization, and grant-aware action visibility.
 */

import { z } from "zod";

import {
  decodeCursor,
  DEFAULT_PAGE_LIMIT,
  encodeCursor,
  hashCursorFilter,
  isOwnerGrant,
  matches,
  matchesQuery,
  packPageWithinBytes,
  PREVIEW_MAX_CHARS,
  previewText,
  recordId,
  recordTest,
  resolveQuery,
  selects,
  seq,
  sliceFieldUtf8,
  streamId,
  SUMMARY_DEFAULT_MAX_BYTES,
  SUMMARY_HARD_MAX_BYTES,
  UnknownId,
  ValidationError,
} from "@niwa-labs/core";
import type {
  ActionDescription,
  FieldChunk,
  Grant,
  Journal,
  JournalReader,
  RecordFilterInput,
  RecordId,
  Seq,
  StoredRecord,
  StreamId,
} from "@niwa-labs/core";
import {
  CAUSES_ACTION,
  RECORDS_READ_ACTION,
  RECORDS_SEARCH_ACTION,
  TRACE_ACTION,
} from "@niwa-labs/client";
import type {
  CausesAnswer,
  RecordAnswer,
  RecordsReadInput,
  RecordsSearchInput,
  RecordWalkInput,
  TracedRecordAnswer,
  TracedRecordsAnswer,
} from "@niwa-labs/client";
import { pluginName } from "@niwa-labs/plugin";

/** Plugin names stamped on built-in host, access, and dynamic plugin lifecycle actions. */
export const HOST_PLUGIN_NAME = pluginName("host");
export const ACCESS_PLUGIN_NAME = pluginName("access");
export const PLUGIN_PLUGIN_NAME = pluginName("plugin");

/** Concise domain summaries for built-in host domains in MCP instructions and discovery. */
export const HOST_PLUGIN_SUMMARY = "Host journal records, causal traces, and catalog";
export const ACCESS_PLUGIN_SUMMARY = "Grants, access profiles, rule checks, and switch";
export const PLUGIN_PLUGIN_SUMMARY = "Dynamic plugin installs, rollbacks, and release history";

/** High-frequency bookkeeping record types omitted from `niwa.records.search` by default. */
const DEFAULT_SEARCH_NOISE = [
  "session.activity",
  "niwa.step.intent",
  "niwa.step.decision",
  "niwa.subscription.position",
] as const;

const SCAN_CHUNK = 1000;
const PAGE_ENVELOPE_RESERVE_BYTES = 512;
const BeforeSeqCursorKey = z.number().int().positive();

function recordMaxDataBytes(pageBudgetBytes: number): number {
  return Math.max(256, pageBudgetBytes - PAGE_ENVELOPE_RESERVE_BYTES);
}
const TraceCursorKey = z.tuple([z.number().int().nonnegative(), z.string().min(1)]);
const CauseCursorKey = z.string().min(1);

/** Whether `rights` has at least one `call` rule covering `action` (respecting irreversibility). */
export function canCallAction(
  rights: Grant | "unlimited",
  action: Pick<ActionDescription, "name" | "effect">,
): boolean {
  if (rights === "unlimited" || isOwnerGrant(rights)) return true;
  return rights.rules.some(
    (entry) =>
      entry.verb === "call" &&
      matches(entry.name, action.name) &&
      !(action.effect === "irreversible" && entry.name.includes("*")),
  );
}

function globToRegex(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  );
}

function recordReadHint(id: RecordId, totalBytes: number, chunkThresholdBytes: number): string {
  const full = `niwa.records.read({ id: ${JSON.stringify(id)}, detail: "record" })`;
  if (totalBytes > chunkThresholdBytes) {
    return `${full} or chunked niwa.records.read({ id: ${JSON.stringify(id)}, field: "data", offsetBytes: 0 })`;
  }
  return full;
}

/** Format a stored record either as canonical full `StoredRecord` (`detail: "record"`) or compact summary. */
export function formatRecord(
  record: StoredRecord,
  opts: {
    readonly detail: "summary" | "record";
    readonly includeData: boolean;
    readonly includeActor?: boolean;
    readonly keepGraphFields?: boolean;
    readonly maxDataBytes?: number;
  },
): { readonly view: RecordAnswer; readonly oversizedData?: string } {
  if (opts.detail === "record") {
    return {
      view: {
        id: record.id,
        seq: record.seq,
        stream: record.stream,
        type: record.type,
        schema: record.schema,
        data: record.data,
        actor: record.actor,
        cause: record.cause,
        root: record.root,
        at: record.at,
      },
    };
  }

  const base: RecordAnswer = {
    id: record.id,
    seq: record.seq,
    stream: record.stream,
    type: record.type,
    at: record.at,
    ...(record.schema !== 1 ? { schema: record.schema } : {}),
    ...(opts.keepGraphFields
      ? { cause: record.cause, root: record.root }
      : {
          ...(record.cause !== null ? { cause: record.cause } : {}),
          ...(record.root !== record.id ? { root: record.root } : {}),
        }),
    ...(opts.includeActor ? { actor: record.actor } : {}),
  };

  if (record.data === undefined) return { view: base };

  const raw = typeof record.data === "string" ? record.data : JSON.stringify(record.data);
  if (raw === undefined) return { view: base };
  const totalBytes = Buffer.byteLength(raw, "utf8");

  if (opts.includeData) {
    if (opts.maxDataBytes !== undefined && totalBytes > opts.maxDataBytes) {
      const prev = previewText(raw, PREVIEW_MAX_CHARS);
      return {
        view: {
          ...base,
          preview: prev.text,
          truncated: true,
          totalBytes,
          readHint: recordReadHint(record.id, totalBytes, opts.maxDataBytes),
        },
        oversizedData: raw,
      };
    }
    return { view: { ...base, data: record.data } };
  }

  const prev = previewText(raw, PREVIEW_MAX_CHARS);
  return {
    view: {
      ...base,
      preview: prev.text,
      ...(prev.truncated
        ? {
            truncated: true,
            totalBytes,
            readHint: recordReadHint(record.id, totalBytes, SUMMARY_DEFAULT_MAX_BYTES),
          }
        : {}),
    },
  };
}

/** Extract a field from `record.data` (`"data"` or dotted path) as UTF-8 text for chunked reading. */
function extractRecordField(data: unknown, field: string): string | undefined {
  if (field === "data") {
    if (data === undefined) return undefined;
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  if (data === null || typeof data !== "object") return undefined;
  const obj = data as Record<string, unknown>;
  let value: unknown;
  if (Object.hasOwn(obj, field)) {
    value = obj[field];
  } else {
    value = obj;
    for (const part of field.split(".")) {
      if (value === null || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[part];
    }
  }
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** Scan matching records in `(from, upTo]` keeping the last `count` matches in ascending order. */
function scanTailWindow(
  journal: JournalReader,
  from: Seq,
  upTo: Seq,
  count: number,
  predicate: (record: StoredRecord) => boolean,
  stream?: StreamId,
): StoredRecord[] {
  if (upTo <= from) return [];
  const window: StoredRecord[] = [];
  let cursor = from;
  for (;;) {
    const chunk = journal.since(cursor, undefined, SCAN_CHUNK, stream);
    for (const record of chunk) {
      if (record.seq > upTo) return window;
      if (!predicate(record)) continue;
      window.push(record);
      if (window.length > count) window.shift();
    }
    const last = chunk.at(-1);
    if (last === undefined || chunk.length < SCAN_CHUNK) return window;
    cursor = last.seq;
  }
}

/** Scan matching records in `(from, upTo]` taking up to `count` matches in ascending order. */
function scanForwardWindow(
  journal: JournalReader,
  from: Seq,
  upTo: Seq,
  count: number,
  predicate: (record: StoredRecord) => boolean,
  stream?: StreamId,
): StoredRecord[] {
  if (upTo <= from) return [];
  const out: StoredRecord[] = [];
  let cursor = from;
  for (;;) {
    const chunk = journal.since(cursor, undefined, SCAN_CHUNK, stream);
    for (const record of chunk) {
      if (record.seq > upTo) return out;
      if (!predicate(record)) continue;
      out.push(record);
      if (out.length >= count) return out;
    }
    const last = chunk.at(-1);
    if (last === undefined || chunk.length < SCAN_CHUNK) return out;
    cursor = last.seq;
  }
}

export interface RecordsPageResult {
  readonly records: RecordAnswer[];
  readonly next: Seq;
  readonly nextCursor?: string;
  readonly hasMore?: true;
  readonly chunk?: FieldChunk;
}

/** Execute `niwa.records.read` with point-read, chunking, cursor pagination, and 16 KiB byte ceiling. */
export function readJournalRecords(
  journal: Journal,
  input: z.infer<typeof RecordsReadInput>,
): RecordsPageResult {
  if (input.tail !== undefined && input.limit !== undefined) {
    throw new ValidationError("cannot pass both tail and limit to niwa.records.read");
  }
  if (input.cursor !== undefined && input.from !== undefined) {
    throw new ValidationError("cannot pass both cursor and from to niwa.records.read");
  }
  if (
    input.id !== undefined &&
    (input.from !== undefined || input.tail !== undefined || input.cursor !== undefined)
  ) {
    throw new ValidationError("cannot combine id with from, tail, or cursor in niwa.records.read");
  }
  if ((input.field !== undefined || input.offsetBytes !== undefined) && input.id === undefined) {
    throw new ValidationError("field and offsetBytes require id in niwa.records.read");
  }

  // Point read by RecordId (optionally reading a large field chunk by UTF-8 offset).
  if (input.id !== undefined) {
    const record = journal.get(recordId(input.id));
    if (record === undefined) {
      if (input.field !== undefined) throw new UnknownId(input.id, "record");
      return { records: [], next: journal.last() };
    }
    if (input.field !== undefined) {
      const content = extractRecordField(record.data, input.field);
      if (content === undefined) {
        throw new ValidationError(`field "${input.field}" was not found on record "${record.id}"`);
      }
      const chunk = sliceFieldUtf8({
        field: input.field,
        content,
        offsetBytes: input.offsetBytes,
        maxBytes: input.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES,
      });
      const { view } = formatRecord(record, { detail: "summary", includeData: false });
      return { records: [view], next: record.seq, chunk };
    }

    const detail = input.detail ?? "summary";
    const includeData = detail === "record" ? true : (input.includeData ?? true);
    const maxDataBytes = detail === "record" ? undefined : (input.maxBytes ?? SUMMARY_HARD_MAX_BYTES);
    const { view, oversizedData } = formatRecord(record, { detail, includeData, maxDataBytes });
    if (oversizedData !== undefined) {
      const chunk = sliceFieldUtf8({
        field: "data",
        content: oversizedData,
        offsetBytes: 0,
        maxBytes: input.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES,
      });
      return { records: [view], next: record.seq, chunk };
    }
    return { records: [view], next: record.seq };
  }

  const detail = input.detail ?? "summary";
  const includeData = detail === "record" ? true : (input.includeData ?? false);
  const maxBytes = input.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES;
  const pageMaxDataBytes = detail === "record" ? undefined : recordMaxDataBytes(maxBytes);
  const from = seq(input.from ?? 0);
  const query = resolveQuery({
    from,
    ...(input.types === undefined ? {} : { types: input.types }),
    ...(input.filter === undefined ? {} : { filter: input.filter }),
    ...(input.stream === undefined ? {} : { stream: input.stream }),
  });
  const end = journal.last();

  // Forward positional read (`from` passed without `tail`).
  if (input.from !== undefined && input.tail === undefined) {
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    const raw = journal.query(query, limit + 1);
    const hasMoreByLimit = raw.length > limit;
    const candidates = hasMoreByLimit ? raw.slice(0, limit) : raw;
    const formatted = candidates.map((row) =>
      formatRecord(row, {
        detail,
        includeData,
        ...(pageMaxDataBytes === undefined ? {} : { maxDataBytes: pageMaxDataBytes }),
      }).view,
    );

    let kept = formatted;
    let stoppedByBytes = false;
    if (detail !== "record") {
      const packed = packPageWithinBytes(
        formatted,
        maxBytes,
        (items, more) => ({
          records: items,
          next: items.at(-1)?.seq ?? end,
          ...(more ? { hasMore: true } : {}),
        }),
        hasMoreByLimit,
      );
      kept = packed.items;
      stoppedByBytes = packed.stoppedByBytes;
    }

    const hasMore = hasMoreByLimit || stoppedByBytes;
    const next = hasMore ? seq(kept.at(-1)?.seq ?? from) : seq(Math.max(end, from));
    return {
      records: kept,
      next,
      ...(hasMore ? { hasMore: true as const } : {}),
    };
  }

  // Tail / historical backward cursor read.
  const count = input.tail ?? input.limit ?? DEFAULT_PAGE_LIMIT;
  const filterHash = hashCursorFilter({
    types: input.types ?? null,
    filter: input.filter ?? null,
    stream: input.stream ?? null,
    from: input.from ?? null,
  });
  const beforeSeq =
    input.cursor === undefined
      ? undefined
      : decodeCursor(input.cursor, {
          action: RECORDS_READ_ACTION,
          filterHash,
          keySchema: BeforeSeqCursorKey,
        }).key;

  const raw =
    beforeSeq === undefined
      ? journal.tail(query, count + 1)
      : scanTailWindow(
          journal,
          from,
          seq(Math.min(end, beforeSeq - 1)),
          count + 1,
          (record) => matchesQuery(query, record),
          query.stream,
        );

  const hasEarlierByLimit = raw.length > count;
  const window = hasEarlierByLimit ? raw.slice(raw.length - count) : raw;
  const formatted = window.map((row) =>
    formatRecord(row, {
      detail,
      includeData,
      ...(pageMaxDataBytes === undefined ? {} : { maxDataBytes: pageMaxDataBytes }),
    }).view,
  );

  let kept = formatted;
  let stoppedByBytes = false;
  if (detail !== "record") {
    // Pack newest-first so the most recent records in the window are preserved, then restore ASC order.
    const reversed = [...formatted].reverse();
    const packed = packPageWithinBytes(
      reversed,
      maxBytes,
      (items, more) => ({
        records: items,
        next: end,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasEarlierByLimit,
    );
    kept = packed.items.reverse();
    stoppedByBytes = packed.stoppedByBytes;
  }

  const hasEarlier = hasEarlierByLimit || stoppedByBytes;
  const next =
    beforeSeq !== undefined ? seq(Math.max(kept.at(-1)?.seq ?? 0, from)) : seq(Math.max(end, from));
  const firstKept = kept[0];
  return {
    records: kept,
    next,
    ...(hasEarlier && firstKept !== undefined
      ? {
          hasMore: true as const,
          nextCursor: encodeCursor({ a: RECORDS_READ_ACTION, f: filterHash, k: firstKept.seq }),
        }
      : {}),
  };
}

/** Execute `niwa.records.search` with noise filtering, type intersection, cursors, and 16 KiB byte ceiling. */
export function searchJournalRecords(
  journal: Journal,
  input: z.infer<typeof RecordsSearchInput>,
): RecordsPageResult {
  if (input.tail !== undefined && input.limit !== undefined) {
    throw new ValidationError("cannot pass both tail and limit to niwa.records.search");
  }
  if (input.cursor !== undefined && input.from !== undefined) {
    throw new ValidationError("cannot pass both cursor and from to niwa.records.search");
  }

  const detail = input.detail ?? "summary";
  const includeData = detail === "record" ? true : (input.includeData ?? false);
  const pageMaxDataBytes = detail === "record" ? undefined : recordMaxDataBytes(SUMMARY_DEFAULT_MAX_BYTES);
  const from = seq(input.from ?? 0);
  const filter: RecordFilterInput = input.filter ?? {};
  const stream = input.stream === undefined ? undefined : streamId(input.stream);

  const positivePatterns = [
    ...(input.types ?? []),
    ...(filter.types ?? []).filter((t) => !t.startsWith("!")),
  ].map(globToRegex);

  const excludedNoise =
    input.includeNoise === true
      ? new Set<string>()
      : new Set<string>(
          DEFAULT_SEARCH_NOISE.filter((noiseType) => !positivePatterns.some((re) => re.test(noiseType))),
        );

  const end = seq(Math.min(journal.last(), filter.until ?? Number.MAX_SAFE_INTEGER));
  const baseTest = recordTest(filter, journal, end);
  const extraTypes = input.types;
  const predicate = (record: StoredRecord): boolean => {
    if (excludedNoise.has(record.type)) return false;
    if (extraTypes !== undefined && extraTypes.length > 0 && !extraTypes.some((sel) => selects(sel, record.type))) {
      return false;
    }
    return baseTest(record);
  };

  // Forward search (`from` passed without `tail`).
  if (input.from !== undefined && input.tail === undefined) {
    const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
    const raw = scanForwardWindow(journal, from, end, limit + 1, predicate, stream);
    const hasMoreByLimit = raw.length > limit;
    const candidates = hasMoreByLimit ? raw.slice(0, limit) : raw;
    const formatted = candidates.map((row) =>
      formatRecord(row, {
        detail,
        includeData,
        ...(pageMaxDataBytes === undefined ? {} : { maxDataBytes: pageMaxDataBytes }),
      }).view,
    );

    let kept = formatted;
    let stoppedByBytes = false;
    if (detail !== "record") {
      const packed = packPageWithinBytes(
        formatted,
        SUMMARY_DEFAULT_MAX_BYTES,
        (items, more) => ({
          records: items,
          next: items.at(-1)?.seq ?? end,
          ...(more ? { hasMore: true } : {}),
        }),
        hasMoreByLimit,
      );
      kept = packed.items;
      stoppedByBytes = packed.stoppedByBytes;
    }

    const hasMore = hasMoreByLimit || stoppedByBytes;
    const next = hasMore ? seq(kept.at(-1)?.seq ?? from) : seq(Math.max(end, from));
    return {
      records: kept,
      next,
      ...(hasMore ? { hasMore: true as const } : {}),
    };
  }

  // Tail / historical backward cursor search.
  const count = input.tail ?? input.limit ?? DEFAULT_PAGE_LIMIT;
  const filterHash = hashCursorFilter({
    filter,
    types: input.types ?? null,
    stream: input.stream ?? null,
    includeNoise: input.includeNoise ?? false,
    from: input.from ?? null,
  });
  const beforeSeq =
    input.cursor === undefined
      ? undefined
      : decodeCursor(input.cursor, {
          action: RECORDS_SEARCH_ACTION,
          filterHash,
          keySchema: BeforeSeqCursorKey,
        }).key;

  const upTo = beforeSeq === undefined ? end : seq(Math.min(end, beforeSeq - 1));
  const raw = scanTailWindow(journal, from, upTo, count + 1, predicate, stream);
  const hasEarlierByLimit = raw.length > count;
  const window = hasEarlierByLimit ? raw.slice(raw.length - count) : raw;
  const formatted = window.map((row) =>
    formatRecord(row, {
      detail,
      includeData,
      ...(pageMaxDataBytes === undefined ? {} : { maxDataBytes: pageMaxDataBytes }),
    }).view,
  );

  let kept = formatted;
  let stoppedByBytes = false;
  if (detail !== "record") {
    const reversed = [...formatted].reverse();
    const packed = packPageWithinBytes(
      reversed,
      SUMMARY_DEFAULT_MAX_BYTES,
      (items, more) => ({
        records: items,
        next: end,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
      }),
      hasEarlierByLimit,
    );
    kept = packed.items.reverse();
    stoppedByBytes = packed.stoppedByBytes;
  }

  const hasEarlier = hasEarlierByLimit || stoppedByBytes;
  const next =
    beforeSeq !== undefined ? seq(Math.max(kept.at(-1)?.seq ?? 0, from)) : seq(Math.max(end, from));
  const firstKept = kept[0];
  return {
    records: kept,
    next,
    ...(hasEarlier && firstKept !== undefined
      ? {
          hasMore: true as const,
          nextCursor: encodeCursor({ a: RECORDS_SEARCH_ACTION, f: filterHash, k: firstKept.seq }),
        }
      : {}),
  };
}

/** Execute `niwa.trace`: depth-bounded deterministic `(seq, id)` walk with type filter and cursor pagination. */
export function traceJournalRecords(
  journal: Journal,
  input: z.infer<typeof RecordWalkInput>,
): TracedRecordsAnswer {
  const rootId = recordId(input.id);
  const rootRecord = journal.get(rootId);
  if (rootRecord === undefined) return { nodes: [] };

  const maxDepth = input.maxDepth ?? 8;
  const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
  const detail = input.detail ?? "summary";
  const includeData = detail === "record" ? true : (input.includeData ?? false);
  const filterHash = hashCursorFilter({
    id: input.id,
    types: input.types ?? null,
    maxDepth,
  });
  const after =
    input.cursor === undefined
      ? undefined
      : decodeCursor(input.cursor, {
          action: TRACE_ACTION,
          filterHash,
          keySchema: TraceCursorKey,
        }).key;

  const depths = new Map<RecordId, number>([[rootId, 0]]);
  const records = new Map<RecordId, StoredRecord>([[rootId, rootRecord]]);
  let depthCapped = false;

  let frontier: RecordId[] = [rootId];
  for (let d = 0; d <= maxDepth && frontier.length > 0; d += 1) {
    const nextFrontier: RecordId[] = [];
    for (const current of frontier) {
      for (const childId of journal.dependentsOf(current)) {
        if (depths.has(childId)) continue;
        const childRecord = journal.get(childId);
        if (childRecord === undefined) continue;
        if (d === maxDepth) {
          depthCapped = true;
          continue;
        }
        depths.set(childId, d + 1);
        records.set(childId, childRecord);
        nextFrontier.push(childId);
      }
    }
    frontier = nextFrontier;
  }

  let discovered = [...records.values()].sort(
    (a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  if (input.types !== undefined && input.types.length > 0) {
    discovered = discovered.filter((row) => input.types!.some((sel) => selects(sel, row.type)));
  }
  if (after !== undefined) {
    const [afterSeq, afterId] = after;
    discovered = discovered.filter(
      (row) => row.seq > afterSeq || (row.seq === afterSeq && row.id > afterId),
    );
  }

  const hasMoreByLimit = discovered.length > limit;
  const candidates = hasMoreByLimit ? discovered.slice(0, limit) : discovered;
  const maxDataBytes = detail === "record" ? undefined : recordMaxDataBytes(SUMMARY_DEFAULT_MAX_BYTES);
  const formatted: TracedRecordAnswer[] = candidates.map((row) => ({
    ...formatRecord(row, {
      detail,
      includeData,
      keepGraphFields: true,
      ...(maxDataBytes === undefined ? {} : { maxDataBytes }),
    }).view,
    depth: depths.get(row.id) ?? 0,
  }));

  let kept = formatted;
  let stoppedByBytes = false;
  if (detail !== "record") {
    const packed = packPageWithinBytes(
      formatted,
      SUMMARY_DEFAULT_MAX_BYTES,
      (items, more) => ({
        nodes: items,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
        ...(depthCapped ? { depthCapped: true } : {}),
      }),
      hasMoreByLimit,
    );
    kept = packed.items;
    stoppedByBytes = packed.stoppedByBytes;
  }

  const hasMore = hasMoreByLimit || stoppedByBytes;
  const last = kept.at(-1);
  return {
    nodes: kept,
    ...(hasMore && last !== undefined
      ? {
          hasMore: true as const,
          nextCursor: encodeCursor({ a: TRACE_ACTION, f: filterHash, k: [last.seq, last.id] }),
        }
      : {}),
    ...(depthCapped ? { depthCapped: true as const } : {}),
  };
}

/** Execute `niwa.causes`: depth-bounded upward causal walk with type filter and cursor pagination. */
export function causesJournalRecords(
  journal: Journal,
  input: z.infer<typeof RecordWalkInput>,
): CausesAnswer {
  const startId = recordId(input.id);
  const startRecord = journal.get(startId);
  if (startRecord === undefined) return { nodes: [] };

  const maxDepth = input.maxDepth ?? 8;
  const limit = input.limit ?? DEFAULT_PAGE_LIMIT;
  const detail = input.detail ?? "summary";
  const includeData = detail === "record" ? true : (input.includeData ?? false);
  const filterHash = hashCursorFilter({
    id: input.id,
    types: input.types ?? null,
    maxDepth,
  });
  const afterId =
    input.cursor === undefined
      ? undefined
      : decodeCursor(input.cursor, {
          action: CAUSES_ACTION,
          filterHash,
          keySchema: CauseCursorKey,
        }).key;

  const seen = new Set<RecordId>([startId]);
  const ordered: StoredRecord[] = [];
  let depthCapped = false;

  let frontier: StoredRecord[] = [startRecord];
  for (let d = 0; d <= maxDepth && frontier.length > 0; d += 1) {
    const nextFrontier: StoredRecord[] = [];
    for (const current of frontier) {
      const parents = journal.linksOf(current.id);
      if (current.cause !== null) parents.unshift(current.cause);
      for (const parentId of parents) {
        if (seen.has(parentId)) continue;
        const parentRecord = journal.get(parentId);
        if (parentRecord === undefined) continue;
        if (d === maxDepth) {
          depthCapped = true;
          continue;
        }
        seen.add(parentId);
        ordered.push(parentRecord);
        nextFrontier.push(parentRecord);
      }
    }
    frontier = nextFrontier;
  }

  let visible =
    input.types !== undefined && input.types.length > 0
      ? ordered.filter((row) => input.types!.some((sel) => selects(sel, row.type)))
      : ordered;

  if (afterId !== undefined) {
    const idx = visible.findIndex((row) => row.id === afterId);
    if (idx < 0) {
      throw new ValidationError(
        `the cursor is not valid for "${CAUSES_ACTION}": pass nextCursor from the previous page with the same filters`,
      );
    }
    visible = visible.slice(idx + 1);
  }

  const hasMoreByLimit = visible.length > limit;
  const candidates = hasMoreByLimit ? visible.slice(0, limit) : visible;
  const maxDataBytes = detail === "record" ? undefined : recordMaxDataBytes(SUMMARY_DEFAULT_MAX_BYTES);
  const formatted = candidates.map((row) =>
    formatRecord(row, {
      detail,
      includeData,
      ...(maxDataBytes === undefined ? {} : { maxDataBytes }),
    }).view,
  );

  let kept = formatted;
  let stoppedByBytes = false;
  if (detail !== "record") {
    const packed = packPageWithinBytes(
      formatted,
      SUMMARY_DEFAULT_MAX_BYTES,
      (items, more) => ({
        nodes: items,
        ...(more ? { hasMore: true, nextCursor: "x".repeat(64) } : {}),
        ...(depthCapped ? { depthCapped: true } : {}),
      }),
      hasMoreByLimit,
    );
    kept = packed.items;
    stoppedByBytes = packed.stoppedByBytes;
  }

  const hasMore = hasMoreByLimit || stoppedByBytes;
  const last = kept.at(-1);
  return {
    nodes: kept,
    ...(hasMore && last !== undefined
      ? {
          hasMore: true as const,
          nextCursor: encodeCursor({ a: CAUSES_ACTION, f: filterHash, k: last.id }),
        }
      : {}),
    ...(depthCapped ? { depthCapped: true as const } : {}),
  };
}
