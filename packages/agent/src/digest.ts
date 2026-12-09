import { createHash } from "node:crypto";

import { RECORD_DATA_LIMIT } from "@niwa-labs/core";
import type { ActionContext, ArtifactStore } from "@niwa-labs/core";
import { sessionRead } from "@niwa-labs/sessions/records";
import type { agentDigestRead } from "./records.ts";

type Input = ReturnType<typeof agentDigestRead.input.parse>;
type Read = ReturnType<typeof sessionRead.output.parse>;
type Part = { upto?: string; text?: string; more: boolean };

type Entry = Extract<NonNullable<Read["digest"]>["view"], { mode: "digest" }>["entries"][number];

/** About how many tokens one window holds, and how many windows one part reads at most. */
const BUDGET = 8_000;
const WINDOWS = 6;

const HEX_16_OR_64 = /^(?:[0-9a-f]{16}|[0-9a-f]{64})$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_16 = /^[0-9a-f]{16}$/;
const BASE10 = /^\d+$/;
const BASE36 = /^[0-9a-z]+$/;

function hashPrefixMatch(a: string, b: string): boolean {
  if (!HEX_16_OR_64.test(a) || !HEX_16_OR_64.test(b)) return false;
  return a === b || a.startsWith(b) || b.startsWith(a);
}

function samePiPosition(aParts: readonly string[], bParts: readonly string[]): boolean {
  const v2 = aParts[1] === "v2" && bParts[1] === "v3" ? aParts : bParts[1] === "v2" && aParts[1] === "v3" ? bParts : undefined;
  const v3 = v2 === aParts ? bParts : v2 === bParts ? aParts : undefined;
  if (v2 === undefined || v3 === undefined || v2.length !== 7 || v3.length !== 6) return false;
  const [, , encodedPath, prefixLenRaw, prefixHash, offsetRaw, afterRaw] = v2;
  const [, , fileKey, prefixLen36, offset36, after36] = v3;
  if (
    encodedPath === undefined ||
    prefixLenRaw === undefined ||
    prefixHash === undefined ||
    offsetRaw === undefined ||
    afterRaw === undefined ||
    fileKey === undefined ||
    prefixLen36 === undefined ||
    offset36 === undefined ||
    after36 === undefined
  ) {
    return false;
  }
  if (!HEX_64.test(prefixHash) || !HEX_16.test(fileKey)) return false;
  if (!BASE10.test(prefixLenRaw) || !BASE10.test(offsetRaw) || !BASE10.test(afterRaw)) return false;
  if (!BASE36.test(prefixLen36) || !BASE36.test(offset36) || !BASE36.test(after36)) return false;
  if (
    Number(prefixLenRaw) !== Number.parseInt(prefixLen36, 36) ||
    Number(offsetRaw) !== Number.parseInt(offset36, 36) ||
    Number(afterRaw) !== Number.parseInt(after36, 36)
  ) {
    return false;
  }
  let rawPath: string;
  try {
    rawPath = decodeURIComponent(encodedPath);
  } catch {
    return false;
  }
  const normalized = rawPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((part) => part.length > 0);
  // Check progressively longer path suffixes (pi stores `--<slug>--/<file>.jsonl` directly under sessions root).
  for (let take = 1; take <= Math.min(4, segments.length); take += 1) {
    const rel = segments.slice(-take).join("/");
    const digest = createHash("sha256").update(`${rel}\0${prefixHash}`).digest("hex").slice(0, 16);
    if (digest === fileKey) return true;
  }
  return false;
}

/**
 * Canonical locator position equivalence across compact/full encodings of the same transcript position
 * (`pi:v2` <-> `pi:v3`, 64-hex <-> 16-hex prefix hashes for `claude-code`, `codex`, `mcode`, `mcode-ledger`).
 */
export function sameLocatorPosition(a: string | undefined, b: string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const aParts = a.split(":");
  const bParts = b.split(":");
  if (aParts[0] !== bParts[0]) return false;
  if (aParts[0] === "pi") return samePiPosition(aParts, bParts);
  // 6-part format: `<kind>:v1:<prefixLen>:<prefixHash>:<byte>:<after>`
  if (
    aParts.length === 6 &&
    bParts.length === 6 &&
    aParts[1] === bParts[1] &&
    (aParts[0] === "claude-code" || aParts[0] === "mcode" || aParts[0] === "mcode-ledger")
  ) {
    return (
      aParts[2] === bParts[2] &&
      hashPrefixMatch(aParts[3]!, bParts[3]!) &&
      aParts[4] === bParts[4] &&
      aParts[5] === bParts[5]
    );
  }
  // 7-part format: `codex:v2:<through>:<digest>:<line>:<byte>:<delivered>`
  if (aParts[0] === "codex" && aParts.length === 7 && bParts.length === 7 && aParts[1] === bParts[1]) {
    return (
      aParts[2] === bParts[2] &&
      hashPrefixMatch(aParts[3]!, bParts[3]!) &&
      aParts[4] === bParts[4] &&
      aParts[5] === bParts[5] &&
      aParts[6] === bParts[6]
    );
  }
  return false;
}

/** The line an entry is told as; a thought or a sealed record says nothing to the agent. */
function line(entry: Entry, session: string): string | undefined {
  const readFull = "truncated" in entry && entry.truncated === true && "readFull" in entry ? entry.readFull : undefined;
  const truncatedHint =
    readFull !== undefined
      ? ` [truncated; read full via session.read({ session: ${JSON.stringify(session)}, atLocator: ${JSON.stringify(readFull.atLocator)}, field: ${JSON.stringify(readFull.field)}${readFull.groupIndex === undefined ? "" : `, groupIndex: ${String(readFull.groupIndex)}`}, offsetBytes: ${String(readFull.offsetBytes)} })]`
      : "";
  switch (entry.kind) {
    case "user":
      return `The owner: ${entry.text ?? ""}${truncatedHint}`;
    case "assistant":
      return `The session: ${entry.text ?? ""}${truncatedHint}`;
    case "tool":
      return `- ${entry.name ?? "a tool"}${entry.target === undefined ? "" : ` ${entry.target}`}: ${entry.status ?? ""}${truncatedHint}`;
    case "result":
      return entry.truncated === true
        ? `- result (${entry.callId}): ${entry.status}${entry.result === undefined ? "" : ` ${entry.result}`}${truncatedHint}`
        : undefined;
    case "compaction":
      return `The session compacted its context: ${entry.summary ?? ""}${truncatedHint}`;
    case "checklist":
      return `Checklist: ${String(entry.done ?? 0)} of ${String(entry.total ?? 0)} done${truncatedHint}`;
    case "permission":
      return `Permission for ${entry.tool ?? "a tool"}: ${entry.outcome ?? ""}`;
    default:
      return undefined;
  }
}

function readable(read: Read): boolean {
  return read.coverage === undefined || (read.coverage.status !== "failed" && read.coverage.status !== "unavailable");
}

/** A complete tail read can set a fresh boundary even when its transcript is empty. */
async function boundary(session: string, ctx: ActionContext): Promise<Part | undefined> {
  const read = await ctx.step(sessionRead, { session, mode: "full", window: { limit: 1 } });
  if (!readable(read)) return undefined;
  const upto = read.records?.at(-1)?.locator;
  if (upto === undefined && read.coverage?.status !== "empty") return undefined;
  return { ...(upto === undefined ? {} : { upto }), more: false };
}

/** Read one part. A fact leaves room for its envelope and the session prompt that will carry it. */
export async function readDigest(input: Input, ctx: ActionContext, artifacts: ArtifactStore): Promise<Part | undefined> {
  const { session, from, ended } = input;
  if (input.pending === true) return boundary(session, ctx);
  const event = ended ? "The session ended." : "The session paused.";
  const lines: string[] = [];
  let upto = from;
  let files: NonNullable<Read["digest"]>["files"] | undefined;
  let more = false;
  let bytes = 0;
  const limit = RECORD_DATA_LIMIT / 2;
  for (let window = 0; window < WINDOWS; window++) {
    const read = await ctx.step(sessionRead, { session, mode: "digest", budget: BUDGET, ...(upto === undefined ? {} : { from: upto }), ...(files === undefined ? {} : { files }) });
    const digest = read.digest;
    if (!readable(read) || digest?.view.mode !== "digest") break;
    if (digest.restarted === true) {
      const tail = await boundary(session, ctx);
      if (tail === undefined) return undefined;
      return { ...tail, text: `${event} Its history started over. Read the transcript with session.read of ${session}.` };
    }
    if (digest.upto === null || sameLocatorPosition(digest.upto, upto)) break;
    const words = digest.view.entries.map((entry) => line(entry, session)).filter((value): value is string => value !== undefined).join("\n");
    const size = Buffer.byteLength(JSON.stringify(words));
    if (words && bytes + size > limit && lines.length > 0) {
      more = true;
      break;
    }
    if (words && size > limit) {
      const artifact = artifacts.put(words, "text/plain;charset=utf-8");
      lines.push(`The transcript excerpt is in artifact ${artifact.digest} (${artifact.size} bytes).`);
    } else if (words) {
      lines.push(words);
    }
    bytes += size;
    upto = digest.upto;
    files = digest.files;
    more = digest.next !== null;
    if (!more) break;
  }
  if (upto === undefined || sameLocatorPosition(upto, from)) return undefined;
  if (lines.length === 0) return { upto, more };
  const head = `${event} What it did${from === undefined ? "" : " since the last digest"}:`;
  if (more) lines.push("(It did more after this: the rest comes with the next digest.)");
  return { upto, text: [head, ...lines].join("\n"), more };
}
