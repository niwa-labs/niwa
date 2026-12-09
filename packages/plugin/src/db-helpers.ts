/**
 * Shared Drizzle / SQLite query helpers for plugins.
 *
 * Kept in `@niwa-labs/plugin` alongside `PluginDb` so every plugin uses the same UTF-8 safe
 * prefix bounds and short-ID lookup predicates without copy-pasting them.
 */

import { and, gte, lt, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

/**
 * Exclusive upper bound for a non-empty prefix in SQLite UTF-8 `BINARY` collation order.
 *
 * Steps by Unicode scalar value (skipping surrogate code points U+D800–U+DFFF and returning
 * `undefined` when no representable upper bound exists, e.g. lone surrogates or all U+10FFFF).
 */
export function prefixUpperBound(prefix: string): string | undefined {
  const points = Array.from(prefix);
  if (points.length === 0) return undefined;
  for (const ch of points) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
  }
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const cp = points[i]!.codePointAt(0)!;
    if (cp < 0x10ffff) {
      const next = cp === 0xd7ff ? 0xe000 : cp + 1;
      return points.slice(0, i).join("") + String.fromCodePoint(next);
    }
  }
  return undefined;
}

/** Indexed B-tree prefix range predicate (`col >= prefix AND col < upper`), with `substr` fallback. */
export function prefixCondition(column: AnySQLiteColumn, prefix: string): SQL {
  const upper = prefixUpperBound(prefix);
  if (upper !== undefined) {
    return and(gte(column, prefix), lt(column, upper))!;
  }
  return and(gte(column, prefix), sql`substr(${column}, 1, ${Array.from(prefix).length}) = ${prefix}`)!;
}

/**
 * SQL predicate matching a short-ID candidate (exact prefix or exact suffix, stripping a leading `…`).
 * Returns `undefined` when the stripped text is empty (matching all rows).
 */
export function shortIdCondition(column: AnySQLiteColumn, text: string): SQL | undefined {
  const bare = text.replace(/^…/, "");
  if (bare.length === 0) return undefined;
  const charLen = Array.from(bare).length;
  const suffix = sql`length(${column}) >= ${charLen} AND substr(${column}, -${charLen}) = ${bare}`;
  return or(prefixCondition(column, bare), suffix);
}
