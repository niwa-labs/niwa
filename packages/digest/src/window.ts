/**
 * Reading a session in windows that fit an honest UTF-8 byte budget.
 *
 * A window takes completed locator groups while the actual serialized JSON size fits within
 * `maxAnswerBytes = min(budget * 4, maxBytes ?? 65536)`. Records sharing a locator (by canonical
 * position equivalence) are never split across windows, and a half-written record ends the window
 * before it so the reader never advances past an incomplete tail. If even the first completed
 * locator group exceeds the budget, it is emitted as a compact card with an explicit `readFull`
 * continuation pointer and `upto`/`next` advance past it once without looping.
 */

import { checklistProgress } from "@niwa-labs/harness";
import type { Locator, SessionRecord } from "@niwa-labs/harness";

import { ARGS_CHARS, RESULT_CHARS, compress, editedPaths, saidOf } from "./compress.ts";
import type { CompressOptions, Compressed } from "./compress.ts";
import type { Brief, DigestEntry, DigestMode, DigestView, ReadField, ReadFullHint } from "./entries.ts";
import { EMPTY_FILE_INDEX } from "./files.ts";
import type { FileIndex } from "./files.ts";
import { cutEnd } from "./truncate.ts";

/** Bytes per estimated token (1 token = 4 UTF-8 bytes). */
const CHARS_PER_TOKEN = 4;

/** Hard byte ceiling for any single digest/brief window response. */
const HARD_MAX_BYTES = 65_536;

/** What an entry costs beside its text: its kind, its status, its source. */
const ENTRY_CHARS = 60;

/** What the marker of an image costs. */
const MARKER_CHARS = 16;

/** Max thinking text length kept in digest when `includeThinking` is enabled. */
const THINKING_CHARS = 500;

/** Max message text length kept in brief `asked`/`answered`/`tentative`. */
const BRIEF_TEXT_CHARS = 1_200;

/** The tokens a text is about. */
export function tokensOf(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** What a window is told. */
export interface WindowOptions {
  readonly mode: DigestMode;
  /** Response budget in tokens (`1 token = 4 UTF-8 bytes`); default 4000 in `history.read`/`session.read`. */
  readonly budget: number;
  /** Optional hard UTF-8 byte cap (default `min(budget * 4, 65536)`). */
  readonly maxBytes?: number;
  /** Optional outer JSON envelope overhead bytes reserved for caller fields. */
  readonly envelopeOverheadBytes?: number;
  /** The file index of the windows before, carried on. */
  readonly files?: FileIndex;
  /** How much of a call's result a digest keeps. */
  readonly resultChars?: number;
  /** Include per-entry `source`/`resultSource` metadata. Default `false`. */
  readonly sources?: boolean;
  /** Include `thinking` entries in `digest`. Default `false`. */
  readonly includeThinking?: boolean;
  /** Canonical locator position equivalence for grouping records sharing a locator. */
  readonly samePosition?: (a: Locator, b: Locator) => boolean;
}

/** One window of a reading. */
export interface DigestWindow {
  readonly view: DigestView;
  /** Where the next window reads from; `null` when the window read to the end of what is there now. */
  readonly next: Locator | null;
  /**
   * The last record the window holds: where a reading of a session that is still growing goes on
   * from later. `null` when it holds none.
   */
  readonly upto: Locator | null;
  /** The file index after this window: what the next one is given. */
  readonly files: FileIndex;
  /** Set when the carried-in file index had to be reset at this window boundary to fit the byte budget. */
  readonly filesReset?: true;
  /** How many records left nothing in the view. */
  readonly omitted: number;
  /** Whether the reading started over on another source: what it holds is the session from its beginning. */
  readonly restarted: boolean;
}

function textLength(value: unknown): number {
  if (value === undefined) return 0;
  return typeof value === "string" ? value.length : (JSON.stringify(value)?.length ?? 0);
}

function textOf(value: unknown): string {
  if (value === undefined) return "";
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "");
}

/** About how many characters a record takes in a mode, before it is compressed. */
export function charsOf(record: SessionRecord, mode: DigestMode, resultChars: number = RESULT_CHARS): number {
  if (mode === "full") return JSON.stringify(record).length;
  switch (record.kind) {
    case "user":
    case "assistant":
      return ENTRY_CHARS + record.text.length + (record.kind === "user" ? MARKER_CHARS * (record.images?.length ?? 0) : 0);
    case "thinking":
      return mode === "brief" ? 0 : ENTRY_CHARS + record.text.length;
    case "tool-call": {
      if (mode === "brief") return 0;
      const named = record.paths === undefined ? (record.target?.length ?? 0) : record.paths.reduce((sum, path) => sum + path.length + 2, 0);
      return ENTRY_CHARS + named + Math.min(textLength(record.input), ARGS_CHARS);
    }
    case "tool-result":
      return mode === "brief" ? 0 : ENTRY_CHARS + Math.min(textLength(record.output) + MARKER_CHARS * (record.images?.length ?? 0), resultChars);
    case "compaction":
      return mode === "brief" ? 0 : ENTRY_CHARS + Math.min(record.summary.length, resultChars);
    case "checklist":
      return ENTRY_CHARS + record.items.reduce((sum, item) => sum + item.text.length + 10, 0);
    case "permission":
    case "nested":
      return mode === "brief" ? 0 : ENTRY_CHARS;
    case "unknown":
      return 0;
  }
}

/**
 * The record as a brief can use it: what a brief never reads (the arguments and results of calls,
 * thoughts, summaries, the raw data of what is not known) is dropped once the record is taken, so a
 * window of a long session does not hold it to its end.
 */
function forBrief(record: SessionRecord): SessionRecord {
  switch (record.kind) {
    case "tool-call": {
      const { input: _input, ...rest } = record;
      return rest;
    }
    case "tool-result": {
      const { output: _output, ...rest } = record;
      return rest;
    }
    case "thinking":
      return { ...record, text: "" };
    case "compaction":
      return { ...record, summary: "" };
    case "unknown":
      return { ...record, raw: undefined };
    default:
      return record;
  }
}

function wireBytesOf(
  view: DigestView,
  next: Locator | null,
  upto: Locator | null,
  files: FileIndex,
  omitted: number,
  restarted: boolean,
  filesReset: boolean,
): number {
  const payload = {
    view,
    next,
    upto,
    ...(view.mode === "brief" && files.files.length === 0 ? {} : { files }),
    ...(filesReset ? { filesReset: true as const } : {}),
    omitted,
    restarted,
  };
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

function readFullOf(locator: Locator, groupIndex: number, field: ReadField): ReadFullHint {
  return {
    atLocator: locator,
    ...(groupIndex > 0 ? { groupIndex } : {}),
    field,
    offsetBytes: 0,
  };
}

function compactDigestCard(record: SessionRecord, groupIndex: number, previewChars: number, includeThinking: boolean): DigestEntry | undefined {
  switch (record.kind) {
    case "user": {
      const said = saidOf(record);
      if (said === undefined) return undefined;
      return {
        kind: "user",
        text: cutEnd(said, previewChars),
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(said, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "text"),
      };
    }
    case "assistant":
      return {
        kind: "assistant",
        text: cutEnd(record.text, previewChars),
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(record.text, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "text"),
      };
    case "thinking":
      if (!includeThinking) return undefined;
      return {
        kind: "thinking",
        text: cutEnd(record.text, previewChars),
        redacted: record.redacted,
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(record.text, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "text"),
      };
    case "tool-call": {
      const inputText = textOf(record.input);
      const target = record.target === undefined ? undefined : cutEnd(record.target, Math.max(40, previewChars));
      return {
        kind: "tool",
        callId: record.callId,
        category: record.category,
        name: record.name,
        ...(target === undefined ? {} : { target }),
        ...(inputText.length > 0 && previewChars > 0 ? { args: cutEnd(inputText, previewChars) } : {}),
        status: "pending",
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(inputText, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "input"),
      };
    }
    case "tool-result": {
      const outputText = textOf(record.output);
      return {
        kind: "result",
        callId: record.callId,
        status: record.ok === false ? "failed" : "done",
        ...(outputText.length > 0 && previewChars > 0 ? { result: cutEnd(outputText, previewChars) } : {}),
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(outputText, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "output"),
      };
    }
    case "compaction":
      return {
        kind: "compaction",
        summary: cutEnd(record.summary, previewChars),
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(record.summary, "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "summary"),
      };
    case "checklist": {
      const progress = checklistProgress(record);
      return {
        kind: "checklist",
        ...progress,
        items: [],
        truncated: true,
        locator: record.locator,
        totalBytes: Buffer.byteLength(JSON.stringify(record.items), "utf8"),
        readFull: readFullOf(record.locator, groupIndex, "raw"),
      };
    }
    case "permission":
      return {
        kind: "permission",
        ...(record.tool === undefined ? {} : { tool: record.tool }),
        outcome: record.outcome,
      };
    case "nested":
      return { kind: "nested", child: record.child };
    case "unknown":
      return undefined;
  }
}

/**
 * Compact an oversized first locator group so the serialized response is bounded by `maxAnswerBytes`
 * and always carries an explicit `readFull` continuation pointer.
 */
function compactOversizedFirstGroup(
  group: readonly SessionRecord[],
  mode: DigestMode,
  maxAnswerBytes: number,
  more: boolean,
  includeThinking: boolean,
  hadInputFiles: boolean,
): { compressed: Compressed; filesReset: boolean } {
  const upto = group[group.length - 1]!.locator;
  const next = more ? upto : null;
  const restarted = group.some((record) => record.reanchored === true);
  const filesReset = hadInputFiles;

  if (mode === "digest") {
    for (const previewChars of [240, 120, 60, 24, 0]) {
      const cards: DigestEntry[] = [];
      let omitted = 0;
      for (const [index, record] of group.entries()) {
        const card = compactDigestCard(record, index, previewChars, includeThinking);
        if (card === undefined) omitted += 1;
        else cards.push(card);
      }
      const view: DigestView = { mode: "digest", entries: cards };
      if (wireBytesOf(view, next, upto, EMPTY_FILE_INDEX, omitted, restarted, filesReset) <= maxAnswerBytes) {
        return { compressed: { view, files: EMPTY_FILE_INDEX, omitted, restarted }, filesReset };
      }
      // If multiple entries in one locator group exceed the ceiling even with short previews,
      // pack as many compact cards as fit (always at least one) and count the rest as omitted.
      if (previewChars === 0 && cards.length > 1) {
        const kept: DigestEntry[] = [];
        for (const card of cards) {
          const candidate = [...kept, card];
          const candOmitted = omitted + (cards.length - candidate.length);
          const candView: DigestView = { mode: "digest", entries: candidate };
          if (kept.length > 0 && wireBytesOf(candView, next, upto, EMPTY_FILE_INDEX, candOmitted, restarted, filesReset) > maxAnswerBytes) {
            break;
          }
          kept.push(card);
        }
        const finalOmitted = omitted + (cards.length - kept.length);
        return {
          compressed: { view: { mode: "digest", entries: kept }, files: EMPTY_FILE_INDEX, omitted: finalOmitted, restarted },
          filesReset,
        };
      }
    }
    const first = group[0]!;
    const fallbackCard = compactDigestCard(first, 0, 0, true);
    return {
      compressed: {
        view: { mode: "digest", entries: fallbackCard === undefined ? [] : [fallbackCard] },
        files: EMPTY_FILE_INDEX,
        omitted: Math.max(0, group.length - (fallbackCard === undefined ? 0 : 1)),
        restarted,
      },
      filesReset,
    };
  }

  if (mode === "brief") {
    for (const previewChars of [240, 120, 60, 24, 0]) {
      const base = compress(group, "brief", { more, sources: false, briefTextChars: Math.max(16, previewChars) });
      const brief = (base.view as Extract<DigestView, { mode: "brief" }>).brief;
      const trimSaid = (items: Brief["asked"]): Brief["asked"] =>
        items.map((item) => ({
          text: cutEnd(item.text, previewChars),
          truncated: true as const,
          locator: item.locator ?? upto,
          totalBytes: item.totalBytes ?? Buffer.byteLength(item.text, "utf8"),
          readFull: item.readFull ?? readFullOf(item.locator ?? upto, 0, "text"),
        }));
      const trimmed: Brief = {
        ...brief,
        asked: trimSaid(brief.asked).slice(0, previewChars === 0 ? 1 : brief.asked.length),
        answered: trimSaid(brief.answered).slice(0, previewChars === 0 ? 1 : brief.answered.length),
        ...(brief.tentative === undefined ? {} : { tentative: trimSaid([brief.tentative])[0]! }),
        changed: previewChars === 0 ? brief.changed.slice(0, 5) : brief.changed,
        ...(brief.checklist === undefined
          ? {}
          : { checklist: { ...brief.checklist, items: previewChars === 0 ? [] : brief.checklist.items } }),
      };
      const view: DigestView = { mode: "brief", brief: trimmed };
      if (wireBytesOf(view, next, upto, EMPTY_FILE_INDEX, base.omitted, restarted, filesReset) <= maxAnswerBytes || previewChars === 0) {
        return { compressed: { view, files: EMPTY_FILE_INDEX, omitted: base.omitted, restarted }, filesReset };
      }
    }
  }

  return {
    compressed: compress(group, mode, { more, sources: false, includeThinking }),
    filesReset: false,
  };
}

/**
 * Read one window from `records`: those after the locator the previous window gave, in the
 * harness's order. Only what the window takes is read past by one group, and the iteration is
 * closed when the window is full.
 */
export async function readWindow(records: AsyncIterable<SessionRecord>, options: WindowOptions): Promise<DigestWindow> {
  const maxAnswerBytes = Math.max(
    1,
    Math.min(options.budget * CHARS_PER_TOKEN, options.maxBytes ?? HARD_MAX_BYTES) - (options.envelopeOverheadBytes ?? 0),
  );
  const sources = options.sources ?? false;
  const includeThinking = options.includeThinking ?? false;
  const samePos = options.samePosition ?? ((a: Locator, b: Locator) => a === b);
  const textChars = Math.min(2_000, Math.max(300, Math.floor(options.budget * CHARS_PER_TOKEN * 0.4)));
  const resultChars = options.resultChars ?? Math.min(RESULT_CHARS, Math.max(300, Math.floor(maxAnswerBytes * 0.4)));
  const briefTextChars = Math.min(BRIEF_TEXT_CHARS, Math.max(200, Math.floor(maxAnswerBytes * 0.4)));

  const baseCompressOpts = (files: FileIndex | undefined): CompressOptions => ({
    ...(files === undefined ? {} : { files }),
    resultChars,
    sources,
    includeThinking,
    textChars,
    thinkingChars: THINKING_CHARS,
    briefTextChars,
    samePosition: samePos,
  });

  const taken: SessionRecord[] = [];
  let group: SessionRecord[] = [];
  let full = false;
  let upto: Locator | null = null;
  let activeFiles: FileIndex | undefined = options.files;
  let filesReset = false;
  let forcedFirstGroup: Compressed | undefined;

  /**
   * Attempt to append the completed `group` to `taken`.
   * Returns `true` if accepted (or compacted as the first group) and we may continue,
   * or `false` if the window is full (either `group` did not fit or the first group was compacted).
   */
  const take = (more: boolean): { accepted: boolean; stopAfter: boolean } => {
    if (group.length === 0) return { accepted: true, stopAfter: false };
    const normalized = options.mode === "brief" ? group.map(forBrief) : group;
    const candidateUpto = group[group.length - 1]!.locator;
    const candidateRecords = taken.length === 0 ? normalized : [...taken, ...normalized];

    if (options.mode === "full") {
      const compressed = compress(candidateRecords, "full", baseCompressOpts(activeFiles));
      const bytes = wireBytesOf(compressed.view, more ? candidateUpto : null, candidateUpto, compressed.files, compressed.omitted, compressed.restarted, filesReset);
      if (taken.length > 0 && bytes > maxAnswerBytes) return { accepted: false, stopAfter: true };
      taken.push(...normalized);
      upto = candidateUpto;
      group = [];
      return { accepted: true, stopAfter: false };
    }

    const compressed = compress(candidateRecords, options.mode, { ...baseCompressOpts(activeFiles), more });
    const bytes = wireBytesOf(
      compressed.view,
      more ? candidateUpto : null,
      candidateUpto,
      compressed.files,
      compressed.omitted,
      compressed.restarted,
      filesReset,
    );

    if (bytes <= maxAnswerBytes) {
      taken.push(...normalized);
      upto = candidateUpto;
      group = [];
      return { accepted: true, stopAfter: false };
    }

    if (taken.length > 0) {
      // Adding this group (or the file-index paths it introduces) would exceed the honest byte ceiling.
      return { accepted: false, stopAfter: true };
    }

    // First group alone exceeded `maxAnswerBytes`. First check whether resetting a large carried-in
    // file dictionary makes it fit cleanly without truncating the group itself.
    if (activeFiles !== undefined && activeFiles.files.length > 0) {
      const fresh = compress(normalized, options.mode, { ...baseCompressOpts(EMPTY_FILE_INDEX), more });
      const freshBytes = wireBytesOf(
        fresh.view,
        more ? candidateUpto : null,
        candidateUpto,
        fresh.files,
        fresh.omitted,
        fresh.restarted,
        true,
      );
      if (freshBytes <= maxAnswerBytes) {
        activeFiles = EMPTY_FILE_INDEX;
        filesReset = true;
        taken.push(...normalized);
        upto = candidateUpto;
        group = [];
        return { accepted: true, stopAfter: false };
      }
    }

    // Even the first completed locator group alone exceeds `maxAnswerBytes`: emit compact card(s)
    // with explicit `readFull` pointers and advance `upto`/`next` past this group once.
    const compacted = compactOversizedFirstGroup(
      group,
      options.mode,
      maxAnswerBytes,
      more,
      includeThinking,
      (activeFiles?.files.length ?? 0) > 0,
    );
    forcedFirstGroup = compacted.compressed;
    filesReset = compacted.filesReset;
    upto = candidateUpto;
    group = [];
    return { accepted: true, stopAfter: true };
  };

  for await (const record of records) {
    if (record.incomplete) {
      // What was read before it is whole, unless it is part of the same record.
      if (group.length > 0 && !samePos(group[0]!.locator, record.locator)) take(true);
      full = true;
      break;
    }
    if (group.length > 0 && !samePos(group[0]!.locator, record.locator)) {
      const step = take(true);
      if (!step.accepted || step.stopAfter) {
        full = true;
        break;
      }
    }
    group.push(record);
  }

  // The last group read is whole only when the reading ended by itself; it may not fit.
  if (!full && group.length > 0) {
    const step = take(false);
    if (!step.accepted) full = true;
  }

  const exhausted = !full;
  const compressed =
    forcedFirstGroup ??
    compress(taken, options.mode, {
      ...baseCompressOpts(activeFiles),
      more: !exhausted,
    });
  return {
    view: compressed.view,
    next: exhausted ? null : upto,
    upto,
    files: compressed.files,
    ...(filesReset ? { filesReset: true as const } : {}),
    omitted: compressed.omitted,
    restarted: compressed.restarted,
  };
}
