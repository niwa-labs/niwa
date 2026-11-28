import { createHash } from "node:crypto";

/** Stable UUID of a workflow question attempt. */
export function promptUuid(key: string): string {
  const bytes = createHash("sha256").update("niwa-claude-ask\0").update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function receiptMeta(key: string) {
  return { niwa: { promptUuid: promptUuid(key) } };
}

/** The answer of a question read from its text, as `ask` reads it: JSON, or JSON in a fenced block. */
export function parseAnswerJson(text: string | undefined): unknown {
  if (text === undefined || text === "") return undefined;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // The answer may be wrapped in a fenced block.
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
    if (fenced !== null && fenced[1] !== undefined) {
      try {
        return JSON.parse(fenced[1].trim()) as unknown;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
