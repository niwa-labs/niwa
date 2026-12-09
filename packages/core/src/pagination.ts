/**
 * Pagination, opaque cursors, text previews, UTF-8 field chunking, and byte-bounded page packing.
 *
 * Every bounded read shares these primitives so cursors are validated against action and filters,
 * truncated text always signals continuation, and page packing never cuts JSON mid-string.
 */

import { z } from "zod";

import { ValidationError } from "./errors.ts";
import { stableJson } from "./record.ts";

export const DEFAULT_PAGE_LIMIT = 20;
export const DEFAULT_MAX_PAGE_LIMIT = 100;
export const SUMMARY_DEFAULT_MAX_BYTES = 16 * 1024;
export const SUMMARY_HARD_MAX_BYTES = 64 * 1024;
export const PREVIEW_MAX_CHARS = 240;

const MAX_CURSOR_BYTES = 2048;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8Encode(text: string): Uint8Array {
  return encoder.encode(text);
}

function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function toBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64url");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(raw: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(raw, "base64url"));
  }
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** Opaque cursor payload encoded as base64url JSON. */
export interface CursorEnvelope<K = unknown> {
  /** Action name that owns this cursor. */
  readonly a: string;
  /** Short sha256 (16 hex) of normalized filter inputs. */
  readonly f?: string;
  /** Optional snapshot sequence or revision bound. */
  readonly s?: number | string;
  /** Last full sort key tuple on the previous page. */
  readonly k: K;
}

/** Deterministic 16-hex hash of normalized filter inputs for cursor binding. */
export function hashCursorFilter(filter: unknown): string {
  const cryptoMod = typeof process !== "undefined" ? process.getBuiltinModule?.("node:crypto") : undefined;
  if (cryptoMod === undefined) throw new Error("node:crypto is unavailable in this environment");
  return cryptoMod.createHash("sha256").update(stableJson(filter ?? null)).digest("hex").slice(0, 16);
}

/** Encode a cursor envelope as an opaque base64url string. */
export function encodeCursor<K>(envelope: CursorEnvelope<K>): string {
  const payload = {
    v: 1,
    a: envelope.a,
    ...(envelope.f === undefined ? {} : { f: envelope.f }),
    ...(envelope.s === undefined ? {} : { s: envelope.s }),
    k: envelope.k,
  };
  return toBase64Url(utf8Encode(JSON.stringify(payload)));
}

/** Decode and validate an opaque cursor against the expected action, filter hash, and key schema. */
export function decodeCursor<K>(
  raw: string,
  expected: {
    readonly action: string;
    readonly filterHash?: string;
    readonly keySchema: z.ZodType<K>;
  },
): { readonly snapshot?: number | string; readonly key: K } {
  const invalid = (): never => {
    throw new ValidationError(
      `the cursor is not valid for "${expected.action}": pass nextCursor from the previous page with the same filters`,
    );
  };
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    utf8ByteLength(raw) > MAX_CURSOR_BYTES ||
    !BASE64URL_PATTERN.test(raw)
  ) {
    invalid();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(fromBase64Url(raw)));
  } catch {
    invalid();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) invalid();
  const obj = parsed as Record<string, unknown>;
  if (obj["v"] !== 1 || obj["a"] !== expected.action) invalid();
  if (expected.filterHash === undefined) {
    if (obj["f"] !== undefined) invalid();
  } else if (obj["f"] !== expected.filterHash) {
    invalid();
  }
  const snapshot = obj["s"];
  if (snapshot !== undefined && typeof snapshot !== "number" && typeof snapshot !== "string") invalid();
  if (typeof snapshot === "number" && !Number.isFinite(snapshot)) invalid();
  const key = expected.keySchema.safeParse(obj["k"]);
  if (!key.success) return invalid();
  return {
    ...(snapshot === undefined ? {} : { snapshot: snapshot as number | string }),
    key: key.data,
  };
}

/** Preview a string on Unicode code-point boundaries without hiding truncation. */
export function previewText(
  text: string,
  maxChars = PREVIEW_MAX_CHARS,
): {
  readonly text: string;
  readonly truncated?: true;
  readonly totalChars?: number;
} {
  const limit = Math.max(0, Math.floor(maxChars));
  const chars = Array.from(text);
  if (chars.length <= limit) return { text };
  const head = limit <= 1 ? "" : chars.slice(0, limit - 1).join("");
  return {
    text: `${head}…`,
    truncated: true,
    totalChars: text.length,
  };
}

/** One UTF-8 slice of a large string field with an exact continuation byte offset. */
export const FieldChunkSchema = z.object({
  field: z.string().min(1),
  offsetBytes: z.number().int().nonnegative(),
  text: z.string(),
  nextOffsetBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().nonnegative(),
});
export type FieldChunk = z.output<typeof FieldChunkSchema>;

function isUtf8Continuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

/** Advance past the single UTF-8 code point starting at `offset`. */
function nextCodePointEnd(buf: Uint8Array, offset: number): number {
  let end = offset + 1;
  while (end < buf.byteLength && isUtf8Continuation(buf[end]!)) end += 1;
  return end;
}

/** Snap an arbitrary byte index backward to the start of a UTF-8 code point, never below `minOffset`. */
function floorCodePointBoundary(buf: Uint8Array, index: number, minOffset: number): number {
  let pos = Math.min(index, buf.byteLength);
  while (pos > minOffset && pos < buf.byteLength && isUtf8Continuation(buf[pos]!)) {
    pos -= 1;
  }
  return pos;
}

/** Slice a UTF-8 string field under a JSON envelope ceiling on exact Unicode code-point boundaries. */
export function sliceFieldUtf8(opts: {
  readonly field: string;
  readonly content: string;
  readonly offsetBytes?: number;
  readonly maxBytes?: number;
  readonly envelopeOverheadBytes?: number;
}): FieldChunk {
  const offsetBytes = opts.offsetBytes ?? 0;
  const maxBytes = opts.maxBytes ?? SUMMARY_DEFAULT_MAX_BYTES;
  const envelopeOverheadBytes = opts.envelopeOverheadBytes ?? 256;

  if (!Number.isInteger(offsetBytes) || offsetBytes < 0) {
    throw new ValidationError(`offsetBytes must be a non-negative integer for field "${opts.field}"`);
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > SUMMARY_HARD_MAX_BYTES) {
    throw new ValidationError(`maxBytes must be an integer between 1 and ${String(SUMMARY_HARD_MAX_BYTES)}`);
  }

  const buf = utf8Encode(opts.content);
  const totalBytes = buf.byteLength;
  if (offsetBytes > totalBytes) {
    throw new ValidationError(
      `offsetBytes (${String(offsetBytes)}) exceeds totalBytes (${String(totalBytes)}) for field "${opts.field}"`,
    );
  }
  if (offsetBytes === totalBytes) {
    return { field: opts.field, offsetBytes, text: "", totalBytes };
  }
  if (isUtf8Continuation(buf[offsetBytes]!)) {
    throw new ValidationError(
      `offsetBytes (${String(offsetBytes)}) is inside a multi-byte UTF-8 character for field "${opts.field}": pass nextOffsetBytes from the previous chunk`,
    );
  }

  const makeChunk = (end: number): FieldChunk => ({
    field: opts.field,
    offsetBytes,
    text: decoder.decode(buf.subarray(offsetBytes, end)),
    ...(end < totalBytes ? { nextOffsetBytes: end } : {}),
    totalBytes,
  });

  const fits = (end: number): boolean =>
    utf8ByteLength(JSON.stringify(makeChunk(end))) + envelopeOverheadBytes <= maxBytes;

  const firstEnd = nextCodePointEnd(buf, offsetBytes);
  if (!fits(firstEnd)) {
    // Always advance by at least one code point so pagination can never stall.
    return makeChunk(firstEnd);
  }

  const maxCandidate = Math.min(totalBytes, offsetBytes + Math.max(firstEnd - offsetBytes, maxBytes));
  if (fits(maxCandidate)) {
    const snapped = floorCodePointBoundary(buf, maxCandidate, firstEnd);
    return makeChunk(snapped);
  }

  let lo = firstEnd;
  let hi = maxCandidate;
  let best = firstEnd;

  while (lo <= hi) {
    const rawMid = Math.floor((lo + hi) / 2);
    const mid = floorCodePointBoundary(buf, rawMid, firstEnd);
    if (mid <= best) {
      // Advance past `mid` by one code point to make progress when `mid` collapses to `best`.
      const step = nextCodePointEnd(buf, mid);
      if (step <= hi && fits(step)) {
        best = step;
        lo = step + 1;
      } else {
        break;
      }
      continue;
    }
    if (fits(mid)) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return makeChunk(best);
}

/** Result of packing a page of items under a serialized UTF-8 byte ceiling. */
export interface PackedPage<T> {
  readonly items: T[];
  readonly stoppedByBytes: boolean;
  readonly bytes: number;
}

/**
 * Pack items sequentially into an envelope under `maxBytes` compact UTF-8 JSON.
 *
 * Always includes at least one item when `items` is non-empty so pagination always advances; stops
 * before exceeding `maxBytes` and reports `stoppedByBytes: true` so the caller emits `nextCursor`.
 */
export function packPageWithinBytes<T>(
  items: readonly T[],
  maxBytes: number,
  buildEnvelope: (packed: readonly T[], hasMore: boolean) => unknown,
  hasMoreAfterItems = false,
): PackedPage<T> {
  if (items.length === 0) {
    return {
      items: [],
      stoppedByBytes: false,
      bytes: utf8ByteLength(JSON.stringify(buildEnvelope([], hasMoreAfterItems))),
    };
  }

  const packed: T[] = [];
  let lastBytes = 0;

  for (let i = 0; i < items.length; i += 1) {
    const candidate = [...packed, items[i]!];
    const hasMore = hasMoreAfterItems || i + 1 < items.length;
    const bytes = utf8ByteLength(JSON.stringify(buildEnvelope(candidate, hasMore)));
    if (packed.length === 0) {
      packed.push(items[i]!);
      lastBytes = bytes;
      if (bytes >= maxBytes && i + 1 < items.length) {
        return { items: packed, stoppedByBytes: true, bytes: lastBytes };
      }
      continue;
    }
    if (bytes > maxBytes) {
      return { items: packed, stoppedByBytes: true, bytes: lastBytes };
    }
    packed.push(items[i]!);
    lastBytes = bytes;
  }

  return { items: packed, stoppedByBytes: false, bytes: lastBytes };
}
