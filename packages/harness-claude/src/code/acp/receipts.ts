/**
 * The reading side of the receipts of questions: what the host reads after a restart to learn how
 * the turn of a question ended (`receipt-writer.ts` says how they are written).
 */

import { readFileSync } from "node:fs";

import { z } from "zod";

import { RECEIPT_VERSION, receiptFileOf } from "./receipt-writer.ts";
import type { PromptReceipt } from "./receipt-writer.ts";

export {
  AnswerSegments,
  RECEIPTS_DIR,
  RECEIPTS_DIR_ENV,
  contentText,
  finalSegmentOf,
  installPromptReceipts,
  receiptKeyOf,
  receiptMeta,
  receiptsDirOf,
  writeReceipt,
} from "./receipt-writer.ts";
export type { PromptReceipt } from "./receipt-writer.ts";

const PromptReceiptSchema = z.object({
  version: z.literal(RECEIPT_VERSION),
  key: z.string().min(1),
  sessionId: z.string().min(1),
  stopReason: z.string().min(1),
  answer: z.string(),
  at: z.number().int().nonnegative(),
}).strict();

/**
 * The receipt under a key for one session, when there is one. A file that cannot be read, does not
 * parse, or names another key or session is no receipt.
 */
export function readReceipt(dir: string, key: string, sessionId: string): PromptReceipt | undefined {
  let text: string;
  try {
    text = readFileSync(receiptFileOf(dir, key), "utf8");
  } catch {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = PromptReceiptSchema.safeParse(data);
  if (!parsed.success || parsed.data.key !== key || parsed.data.sessionId !== sessionId) return undefined;
  return parsed.data;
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
