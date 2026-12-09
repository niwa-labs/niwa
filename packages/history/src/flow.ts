// The history entry for workflow scripts: read the transcript of a session in windows that fit a
// budget, and wait for a watched session to end, each as a step of the script. A step names its
// call (`label`), so a replay does not read or wait again.
//
//   import { readSession, untilSessionEnded } from "@niwa-labs/history/flow"
//   const win = await readSession("read", { session, mode: "digest", from, budget: 40_000 })
//   // win.entries, win.next (null at the end), win.files (give it to the next read), win.omitted
//   const end = await untilSessionEnded("end", { session, timeout: "2h" })
//   // end.ended, end.certainty ("exact" or "guessed"), end.at (the position to read on from)

import type { z } from "zod";

import type { TypeQuery } from "@niwa-labs/core";
import type { Brief, DigestEntry, FileIndex } from "@niwa-labs/digest";
import type { SessionId, SessionRecord } from "@niwa-labs/harness";

import { sessionEnded } from "./records.ts";
import type { EndSignal, ReadAnswerSchema, historyRead } from "./records.ts";

/** `call` is a global of a workflow script. */
declare const call: (name: string, input: unknown, opts?: { label?: string; reason?: string }) => Promise<unknown>;

/** A duration as a script writes it: milliseconds, or a text such as "30s", "5m", "2h". */
export type Duration = number | string;

/** The `wait` of a workflow script, as far as the helpers use it: one query of one type, typed by it. */
type ScriptWait = <D>(query: TypeQuery<D>, opts: { from?: number; timeout?: Duration; label?: string }) => Promise<{ data: D; at: number } | { timedOut: true }>;

/** The `wait` of the script that calls a helper: a global, read when the helper is called. */
function scriptWait(): ScriptWait {
  const wait = (globalThis as { wait?: unknown }).wait;
  if (typeof wait !== "function") throw new Error('@niwa-labs/history/flow runs inside a workflow script: "wait" is not a global here');
  return wait as ScriptWait;
}

/** What a read is given: the session, and what to read of it. */
export type ReadSessionInput = z.input<typeof historyRead.input>;

/** One window of a read. */
export interface SessionWindow {
  /** How the window was kept, as asked: `digest` when the read named no mode, `full` for a read of the records before a locator. */
  readonly mode: "full" | "digest" | "brief";
  /** The entries of a digest, in the order of the session; empty for the other modes. */
  readonly entries: DigestEntry[];
  /** The brief of a `brief` read. */
  readonly brief?: Brief;
  /** The records of a `full` read. */
  readonly records: SessionRecord[];
  /** Where the next window reads from; `null` when this one read to the end of what is there now. */
  readonly next: string | null;
  /** The last record the window holds: where a read of a session that still grows goes on from. */
  readonly upto: string | null;
  /** The file index to give the next read as `files`. */
  readonly files: FileIndex;
  /** True when the file dictionary was reset at this window boundary. */
  readonly filesReset?: true;
  /** How many records left nothing in the window. */
  readonly omitted: number;
  /** True when a read of the records before a locator found more before them; false for every other read. */
  readonly hasEarlier: boolean;
  /** True when the read started over: the position given belonged to another source, and what was gathered before no longer holds. */
  readonly restarted: boolean;
}

function checkCoverage(answer: z.output<typeof ReadAnswerSchema>): void {
  const { coverage } = answer;
  if (coverage !== undefined && (coverage.status === "failed" || coverage.status === "unavailable")) {
    throw new Error(`the session could not be read (${coverage.status}): ${coverage.reason}`);
  }
}

/**
 * Reads a window of a session as the step `label`. A read that could not be made (the harness has
 * no reading side, the transcript is unreadable) throws, never an empty window: "nothing was read"
 * is not "nothing is there".
 */
export async function readSession(label: string, input: ReadSessionInput): Promise<SessionWindow> {
  // Records before a locator are read whole: a digest is the default of a read forward only.
  const mode = input.mode ?? (input.window === undefined ? "digest" : "full");
  if (mode === "full") {
    const baseInput = {
      ...input,
      mode: "full" as const,
      locators: input.locators ?? ("all" as const),
    };
    const answer = (await call("history.read", baseInput, { label })) as z.output<typeof ReadAnswerSchema>;
    checkCoverage(answer);
    const collected: SessionRecord[] = [...((answer.records ?? []) as SessionRecord[])];
    let page = answer.page;
    // When reading forward in full mode without an explicit page limit or window, walk forward pages
    // until `page.hasLater` is false so workflow scripts receive the complete transcript.
    if (input.window === undefined && input.limit === undefined) {
      let pageIndex = 1;
      while (page?.hasLater === true && page.nextLocator !== undefined) {
        const nextAnswer = (await call(
          "history.read",
          { ...baseInput, from: page.nextLocator },
          { label: `${label}~${String(pageIndex)}` },
        )) as z.output<typeof ReadAnswerSchema>;
        checkCoverage(nextAnswer);
        const batch = (nextAnswer.records ?? []) as SessionRecord[];
        if (batch.length === 0) break;
        collected.push(...batch);
        page = nextAnswer.page;
        pageIndex += 1;
      }
    }
    return {
      mode: "full",
      entries: [],
      records: collected,
      next: page?.hasLater === true ? (page.nextLocator ?? null) : null,
      upto: collected.length === 0 ? null : (collected[collected.length - 1]!.locator ?? null),
      files: { files: [] },
      omitted: answer.omittedUnknown ?? 0,
      hasEarlier: input.window !== undefined ? (answer.page?.hasEarlier ?? false) : false,
      restarted: collected.some((record) => record.reanchored === true),
    };
  }

  const answer = (await call(
    "history.read",
    {
      ...input,
      mode,
      ...(input.sources === undefined ? { sources: true } : {}),
    },
    { label },
  )) as z.output<typeof ReadAnswerSchema>;
  checkCoverage(answer);
  const digest = answer.digest;
  if (digest === undefined) {
    return {
      mode,
      entries: [],
      records: [],
      next: null,
      upto: null,
      files: { files: [] },
      omitted: 0,
      hasEarlier: false,
      restarted: false,
    };
  }
  return {
    mode: digest.view.mode,
    entries: digest.view.mode === "digest" ? (digest.view.entries as DigestEntry[]) : [],
    ...(digest.view.mode === "brief" ? { brief: digest.view.brief as Brief } : {}),
    records: [],
    next: digest.next,
    upto: digest.upto,
    files: (digest.files ?? { files: [] }) as FileIndex,
    ...(digest.filesReset ? { filesReset: true as const } : {}),
    omitted: digest.omitted,
    hasEarlier: false,
    restarted: digest.restarted,
  };
}

/** How a watched session ended, with the position of the record that says so; or that it did not end in time. */
export type SessionEnd =
  | { readonly ended: true; readonly certainty: "exact" | "guessed"; readonly why?: EndSignal; readonly at: number }
  | { readonly ended: false };

/**
 * Waits, as the step `label`, for the end of a session a watch follows (`history.watch`): written
 * after `from`, or after the wait began. `exact` when niwa or the harness said so, `guessed` when
 * only a sign points to it. Without a `timeout` it waits for ever; with one it answers
 * `{ ended: false }` when the time runs out.
 */
export async function untilSessionEnded(label: string, opts: { session: SessionId; from?: number; timeout?: Duration }): Promise<SessionEnd> {
  const waited = await scriptWait()(sessionEnded(opts.session), {
    ...(opts.from === undefined ? {} : { from: opts.from }),
    ...(opts.timeout === undefined ? {} : { timeout: opts.timeout }),
    label,
  });
  if ("timedOut" in waited) return { ended: false };
  const { certainty, why } = waited.data;
  return { ended: true, certainty, ...(why === undefined ? {} : { why }), at: waited.at };
}
