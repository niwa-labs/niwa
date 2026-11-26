/**
 * The writing side of the receipts of questions, which runs in the session's own process.
 *
 * The process of a session is its own process group and may outlive the host that asked it. A
 * host that starts again cannot read the answer of the prompt it sent: the connection went with
 * the host. The adapter therefore writes, for a prompt that carries a receipt key in
 * `_meta.niwa.receipt`, one file with the stop reason the agent gave and the answer the turn
 * ended with. Text in the session's log is not a receipt: a log records what the model said, not
 * that the turn ended.
 *
 * The directory is the one the host names in `NIWA_RECEIPTS_DIR`, under the Claude Code home the
 * process may write in inside a box. A file is written once, whole, by a rename.
 *
 * This module imports only Node: inside a box the adapter may read nothing but its own sources,
 * the SDK and the adapter it patches. The host reads receipts through `receipts.ts`.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The variable that names the directory of the receipts to the session's process. */
export const RECEIPTS_DIR_ENV = "NIWA_RECEIPTS_DIR";

/** The directory of the receipts under a Claude Code home. */
export const RECEIPTS_DIR = "niwa-receipts";

export const RECEIPT_VERSION = 1;

/** How long a receipt is kept: a host reads it on the restart after the turn, well within this. */
const RECEIPT_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export interface PromptReceipt {
  readonly version: typeof RECEIPT_VERSION;
  readonly key: string;
  readonly sessionId: string;
  readonly stopReason: string;
  readonly answer: string;
  readonly at: number;
}

/** The receipt key a prompt carries in its `_meta`, when it carries one. */
export function receiptKeyOf(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  const niwa = (meta as { niwa?: unknown }).niwa;
  if (typeof niwa !== "object" || niwa === null) return undefined;
  const key = (niwa as { receipt?: unknown }).receipt;
  return typeof key === "string" && key !== "" ? key : undefined;
}

/** The `_meta` of a prompt that asks for a receipt under this key. */
export function receiptMeta(key: string): { readonly niwa: { readonly receipt: string } } {
  return { niwa: { receipt: key } };
}

export function receiptsDirOf(home: string): string {
  return join(home, RECEIPTS_DIR);
}

export function receiptFileOf(dir: string, key: string): string {
  return join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);
}

/** Write a receipt whole: a reader sees the old file, no file, or the complete new one. */
export function writeReceipt(dir: string, receipt: PromptReceipt, now: number = Date.now()): void {
  if (receipt.key === "" || receipt.sessionId === "" || receipt.stopReason === "" || !Number.isSafeInteger(receipt.at) || receipt.at < 0) {
    throw new Error("a receipt needs a key, a session, a stop reason and a time");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = receiptFileOf(dir, receipt.key);
  const temporary = `${file}.${process.pid}.${now}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  pruneReceipts(dir, now);
}

/** Remove receipts older than they are kept for, and temporary files a writer left behind. */
function pruneReceipts(dir: string, now: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json") && !name.endsWith(".tmp")) continue;
    const path = join(dir, name);
    try {
      const age = now - statSync(path).mtimeMs;
      if (age > (name.endsWith(".tmp") ? 60 * 60 * 1000 : RECEIPT_KEEP_MS)) unlinkSync(path);
    } catch {
      // Another writer may have renamed or removed it.
    }
  }
}

/**
 * The last answer segment of a turn's text.
 *
 * A turn may say several things: what it says before a tool runs is not the answer, and the last
 * segment is. When the turn ended on a tool call, the segment before it is the answer. `starts`
 * holds where each segment begins in the text.
 */
export function finalSegmentOf(text: string, starts: readonly number[]): string {
  for (let index = starts.length - 1; index >= 0; index -= 1) {
    const start = starts[index];
    if (start === undefined) continue;
    const segment = text.slice(start).trim();
    if (segment !== "") return segment;
  }
  return text.trim();
}

/** The answer text of a turn as it streams: text adds to the segment, a tool call starts the next. */
export class AnswerSegments {
  #text = "";
  readonly #starts: number[] = [0];

  text(chunk: string): void {
    this.#text += chunk;
  }

  tool(): void {
    this.#starts.push(this.#text.length);
  }

  final(): string {
    return finalSegmentOf(this.#text, this.#starts);
  }
}

/** The text of an ACP content block: only text is text of the answer, as `answerText` reads it. */
export function contentText(content: unknown): string {
  if (typeof content !== "object" || content === null) return "";
  const block = content as { type?: unknown; text?: unknown };
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

/** The part of an ACP agent the receipts reach: its prompt, and the client its updates go to. */
interface PromptingAgent {
  client: {
    sessionUpdate(notification: { readonly sessionId: string; readonly update: { readonly sessionUpdate: string; readonly content?: unknown } }): Promise<void>;
  };
  prompt(params: { readonly sessionId: string; readonly _meta?: unknown }): Promise<{ readonly stopReason: string }>;
}

/**
 * Makes the agents of a class write a receipt when they answer a prompt that asks for one.
 *
 * The answer is read from the updates the agent sends while the prompt runs, as the host reads a
 * turn's answer: text adds to the answer, a tool call starts its next segment. Only the agent's
 * answer to the prompt ends the turn: a prompt that throws leaves no receipt.
 */
export function installPromptReceipts(
  agentClass: { prototype: PromptingAgent },
  receiptsDir: () => string,
  now: () => number = Date.now,
): void {
  const answering = new Map<string, AnswerSegments>();
  const watched = new WeakSet<object>();
  const watch = (client: PromptingAgent["client"]): void => {
    if (watched.has(client)) return;
    watched.add(client);
    const sessionUpdate = client.sessionUpdate.bind(client);
    client.sessionUpdate = async (notification) => {
      const segments = answering.get(notification.sessionId);
      const update = notification.update;
      if (segments !== undefined) {
        if (update.sessionUpdate === "agent_message_chunk") {
          const text = contentText(update.content);
          if (text !== "") segments.text(text);
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          segments.tool();
        }
      }
      return await sessionUpdate(notification);
    };
  };

  const prompt = agentClass.prototype.prompt;
  agentClass.prototype.prompt = async function (this: PromptingAgent, params) {
    const key = receiptKeyOf(params._meta);
    if (key === undefined) return await prompt.call(this, params);
    watch(this.client);
    const segments = new AnswerSegments();
    answering.set(params.sessionId, segments);
    try {
      const answered = await prompt.call(this, params);
      try {
        writeReceipt(receiptsDir(), {
          version: RECEIPT_VERSION,
          key,
          sessionId: params.sessionId,
          stopReason: answered.stopReason,
          answer: segments.final(),
          at: now(),
        });
      } catch (error) {
        console.error(`The receipt of a prompt could not be written: ${error instanceof Error ? error.message : String(error)}`);
      }
      return answered;
    } finally {
      if (answering.get(params.sessionId) === segments) answering.delete(params.sessionId);
    }
  };
}
