/**
 * A simple search through a session's transcript.
 *
 * The transcript is read through the harness's reading side, as `session.read` reads it, and
 * nothing is copied: a query is matched against each record as it goes by. The match is plain
 * text: every word of the query must be in the record, case aside. There is no index and no
 * embedding.
 *
 * The index of a match counts every record the reading side gives, from the first one, so it is
 * the same index a later fetch of a record uses.
 */

import { z } from "zod";

import { ValidationError, decodeCursor, encodeCursor, hashCursorFilter } from "@niwa-labs/core";
import { failedCoverage } from "@niwa-labs/harness";
import type { Coverage, SessionId, SessionReading, SessionRecord } from "@niwa-labs/harness";

import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_SNIPPET_CHARS } from "./records.ts";
import type { SearchMatch, SearchQuery } from "./records.ts";

/** How far around the match a snippet reaches, on each side (kept <= 240 chars total). */
const SNIPPET_REACH = 110;

const SearchCursorKeySchema = z.object({
  offset: z.number().int().nonnegative(),
});

/** The words of a query, lower case. */
function wordsOf(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter((word) => word.length > 0);
}

/**
 * The snippet of a text that holds every word of the query, or `undefined` when it does not.
 *
 * The snippet is the text around the first word found, whitespace collapsed, cut with "…" where
 * the text goes on, guaranteed `<= 240` characters.
 */
export function matchText(text: string, query: string): string | undefined {
  const matched = matchTextDetailed(text, query);
  return matched?.snippet;
}

export function matchTextDetailed(
  text: string,
  query: string,
): { readonly snippet: string; readonly truncated: boolean } | undefined {
  const words = wordsOf(query);
  if (words.length === 0) return undefined;
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let first = -1;
  for (const word of words) {
    const at = lower.indexOf(word);
    if (at < 0) return undefined;
    if (first < 0 || at < first) first = at;
  }
  let start = Math.max(0, first - SNIPPET_REACH);
  let end = Math.min(flat.length, first + SNIPPET_REACH);
  const truncated = start > 0 || end < flat.length;
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const budget = MAX_SEARCH_SNIPPET_CHARS - prefix.length - suffix.length;
  if (end - start > budget) {
    end = start + budget;
  }
  const snippet = `${prefix}${flat.slice(start, end)}${suffix}`;
  return { snippet, truncated: truncated || snippet.length < flat.length };
}

/** A value as text: a string as it is, anything else as JSON. */
function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/** The text of a record that a search looks in; an unknown or nested record has none. */
export function recordText(record: SessionRecord): string | undefined {
  switch (record.kind) {
    case "user":
    case "assistant":
    case "thinking":
      return record.text;
    case "compaction":
      return record.summary;
    case "tool-call":
      return `${record.name} ${asText(record.input)}`;
    case "checklist":
      return record.items.map((item) => item.text).join("\n");
    case "permission":
      return record.tool;
    case "tool-result":
      return `${record.name ?? ""} ${asText(record.output)}`;
    case "nested":
    case "unknown":
      return undefined;
  }
}

function normalizedKinds(kind: SearchQuery["kind"]): readonly string[] | undefined {
  if (kind === undefined) return undefined;
  return [...new Set(Array.isArray(kind) ? kind : [kind])].sort();
}

export interface SearchPageResult {
  readonly matches: SearchMatch[];
  readonly hasMore?: true;
  readonly nextCursor?: string;
  readonly coverage?: Coverage;
}

export function searchReadField(record: SessionRecord): "text" | "input" | "output" | "summary" | "raw" {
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

export function searchReadHint(
  actionName: string,
  locator: SessionRecord["locator"] | string,
  groupIndex: number,
  field: "text" | "input" | "output" | "summary" | "raw",
  sessionRef?: unknown,
): string {
  const readAction = actionName === "session.search" ? "session.read" : "history.read";
  const parts: string[] = [];
  if (sessionRef !== undefined) parts.push(`session: ${JSON.stringify(sessionRef)}`);
  parts.push(`atLocator: ${JSON.stringify(locator)}`);
  if (groupIndex > 0) parts.push(`groupIndex: ${String(groupIndex)}`);
  parts.push(`field: ${JSON.stringify(field)}`, "offsetBytes: 0");
  return `${readAction}({ ${parts.join(", ")} })`;
}

export interface SearchRecordsOptions {
  readonly session?: unknown;
  readonly samePosition?: (a: SessionRecord["locator"], b: SessionRecord["locator"]) => boolean;
}

/**
 * Search the records of a transcript.
 *
 * It reads only as far as it needs: once it has the matches it answers with and confirms whether
 * there is a `limit + 1`th match, it stops reading.
 */
export async function searchRecords(
  records: AsyncIterable<SessionRecord>,
  query: SearchQuery,
  actionName = "history.search",
  options?: SearchRecordsOptions,
): Promise<{ matches: SearchMatch[]; hasMore?: true; nextCursor?: string }> {
  if (query.offset !== undefined && query.cursor !== undefined) {
    throw new ValidationError("offset and cursor cannot be combined");
  }
  const limit = query.limit ?? DEFAULT_SEARCH_LIMIT;
  const kinds = normalizedKinds(query.kind);
  const kindSet = kinds === undefined ? undefined : new Set(kinds);
  const filterHash = hashCursorFilter({ query: query.query.trim(), kind: kinds ?? null });
  const offset =
    query.cursor !== undefined
      ? decodeCursor(query.cursor, { action: actionName, filterHash, keySchema: SearchCursorKeySchema }).key.offset
      : (query.offset ?? 0);

  const samePos = options?.samePosition ?? ((a: SessionRecord["locator"], b: SessionRecord["locator"]) => a === b);
  const matches: SearchMatch[] = [];
  let found = 0;
  let index = 0;
  let lastLocator: SessionRecord["locator"] | undefined;
  let groupIndex = 0;
  for await (const record of records) {
    if (lastLocator !== undefined && samePos(lastLocator, record.locator)) {
      groupIndex += 1;
    } else {
      lastLocator = record.locator;
      groupIndex = 0;
    }
    if (kindSet === undefined || kindSet.has(record.kind)) {
      const text = recordText(record);
      const matched = text === undefined ? undefined : matchTextDetailed(text, query.query);
      if (matched !== undefined) {
        if (found >= offset + limit) {
          return {
            matches,
            hasMore: true,
            nextCursor: encodeCursor({ a: actionName, f: filterHash, k: { offset: offset + limit } }),
          };
        }
        if (found >= offset) {
          matches.push({
            index,
            kind: record.kind,
            locator: record.locator,
            snippet: matched.snippet,
            ...(matched.truncated
              ? {
                  truncated: true as const,
                  totalBytes: Buffer.byteLength(text!, "utf8"),
                  readHint: searchReadHint(actionName, record.locator, groupIndex, searchReadField(record), options?.session),
                }
              : {}),
          });
        }
        found += 1;
      }
    }
    index += 1;
  }
  return { matches };
}

/**
 * Search a session through its reading side, and say how much of it was read.
 *
 * `coverage` is omitted when `not-scanned` and always included for `empty`, `failed`, or `unavailable`.
 */
export async function searchTranscript(
  reading: SessionReading,
  id: SessionId,
  query: SearchQuery,
  actionName = "history.search",
  sessionRef?: unknown,
): Promise<SearchPageResult> {
  let failure: string | undefined;
  const guarded = async function* (): AsyncGenerator<SessionRecord> {
    try {
      yield* reading.read(id);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
  };
  const found = await searchRecords(guarded(), query, actionName, {
    session: sessionRef ?? { harness: id.harness, native: id.native },
    ...(reading.samePosition === undefined ? {} : { samePosition: (a, b) => reading.samePosition!(a, b) }),
  });
  if (failure !== undefined) return { ...found, coverage: failedCoverage(failure) };
  try {
    const coverage = await reading.coverage(id);
    return {
      ...found,
      ...(coverage.status === "not-scanned" ? {} : { coverage }),
    };
  } catch (error) {
    return { ...found, coverage: failedCoverage(error instanceof Error ? error.message : String(error)) };
  }
}
