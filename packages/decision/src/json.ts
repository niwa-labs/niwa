/**
 * Canonical JSON serialization, prompt-safe JSON escaping, and strict
 * duplicate-key JSON parsing for `@niwa-labs/decision`.
 */

function serializeCanonical(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonical JSON does not allow non-finite number: ${String(value)}`);
      }
      return JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(`canonical JSON does not support value of type ${typeof value}`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError("canonical JSON does not allow circular structures");
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const item: unknown = obj[i];
        if (item === undefined) {
          throw new TypeError(`canonical JSON does not allow undefined at array index ${String(i)}`);
        }
        parts.push(serializeCanonical(item, seen));
      }
      return `[${parts.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("canonical JSON only allows plain objects and arrays");
    }
    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const entry = record[key];
      if (entry === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serializeCanonical(entry, seen)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Deterministic UTF-8 JSON with lexicographically sorted object keys and
 * preserved array order. Rejects non-finite numbers, cycles, and non-plain objects.
 */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new Set());
}

/**
 * Escapes HTML/XML/template structural delimiters (`<`, `>`, `&`) and Unicode
 * line separators (`U+2028`, `U+2029`) inside valid JSON text without altering
 * its parsed JSON value.
 */
export function escapeJsonForPrompt(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const RAW_TEMPLATE_MARKER = /<|>|<\|/;

/**
 * Serializes a validated decision state to canonical prompt-safe UTF-8 JSON.
 * Verifies no raw structural/template markers remain unescaped.
 */
export function serializeDecisionState(state: unknown): string {
  const encoded = escapeJsonForPrompt(canonicalJson(state));
  if (RAW_TEMPLATE_MARKER.test(encoded)) {
    throw new Error("serialized decision state contains unescaped structural markers");
  }
  return encoded;
}

type Frame =
  | { readonly kind: "object"; readonly keys: Set<string>; expectKey: boolean }
  | { readonly kind: "array" };

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function scanStringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      i += 2;
      continue;
    }
    if (ch === 0x22 /* " */) {
      return i;
    }
    i += 1;
  }
  throw new SyntaxError("unterminated JSON string");
}

/**
 * Parses JSON strictly, rejecting any object containing duplicate keys
 * (including Unicode-escaped duplicates such as `"a"` and `"\u0061"`).
 */
export function parseJsonStrict(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  const stack: Frame[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (isJsonWhitespace(ch)) {
      i += 1;
      continue;
    }
    const top = stack[stack.length - 1];
    if (ch === 0x22 /* " */) {
      const end = scanStringEnd(text, i);
      if (top !== undefined && top.kind === "object" && top.expectKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        if (top.keys.has(key)) {
          throw new SyntaxError(`duplicate JSON key: ${JSON.stringify(key)}`);
        }
        top.keys.add(key);
        top.expectKey = false;
      }
      i = end + 1;
      continue;
    }
    if (ch === 0x7b /* { */) {
      stack.push({ kind: "object", keys: new Set(), expectKey: true });
      i += 1;
      continue;
    }
    if (ch === 0x5b /* [ */) {
      stack.push({ kind: "array" });
      i += 1;
      continue;
    }
    if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === 0x2c /* , */) {
      if (top !== undefined && top.kind === "object") {
        top.expectKey = true;
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return parsed;
}
