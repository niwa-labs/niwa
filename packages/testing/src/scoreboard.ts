/**
 * A scoreboard for before/after comparisons: deterministic named invariant checks tagged as
 * working or holdout, stable JSON and Markdown diffs, and a strict non-regression verdict.
 *
 * A snapshot is a set of cases keyed by suite and id. Diffing sorts cases by suite then id and
 * renders keys in a fixed order, so the same snapshots always produce the same bytes regardless
 * of the order the cases were recorded or listed in.
 */

/** The two suites a case may belong to. */
export type ScoreboardSuite = "working" | "holdout";

/** Whether a case passed or failed. */
export type ScoreboardOutcome = "pass" | "fail";

/** One recorded check. */
export interface ScoreboardCase {
  readonly id: string;
  readonly suite: ScoreboardSuite;
  readonly outcome: ScoreboardOutcome;
  /** Optional deterministic note shown in diffs; never a timestamp or a path. */
  readonly detail?: string;
}

/** What a scoreboard records, and what a diff compares. */
export interface ScoreboardSnapshot {
  /** A name for the snapshot, carried into diffs and rendered output. */
  readonly label?: string;
  readonly cases: readonly ScoreboardCase[];
}

/** What a scoreboard is made with. */
export interface ScoreboardOptions {
  readonly label?: string;
}

/** How a case changed from the before snapshot to the after snapshot. */
export type ScoreboardChange = "regressed" | "improved" | "added" | "removed" | "unchanged";

/** One case in a before/after diff. */
export interface ScoreboardDiffCase {
  readonly id: string;
  readonly suite: ScoreboardSuite;
  readonly change: ScoreboardChange;
  readonly before?: ScoreboardOutcome;
  readonly after?: ScoreboardOutcome;
  readonly beforeDetail?: string;
  readonly afterDetail?: string;
}

/** How many cases fell into each change category. */
export interface ScoreboardDiffCounts {
  readonly regressed: number;
  readonly improved: number;
  readonly added: number;
  readonly removed: number;
  readonly unchanged: number;
}

/** The strict non-regression decision, with each category listed explicitly. */
export interface ScoreboardVerdict {
  /** True when nothing blocks: no regression and no blocked removal or new failure. */
  readonly ok: boolean;
  /** Cases that passed before and fail after. Always blocking. */
  readonly regressions: readonly ScoreboardDiffCase[];
  /** Cases that failed before and pass after. Never blocking. */
  readonly improvements: readonly ScoreboardDiffCase[];
  /** Cases only in the after snapshot. */
  readonly added: readonly ScoreboardDiffCase[];
  /** Cases only in the before snapshot. */
  readonly removed: readonly ScoreboardDiffCase[];
  /** Cases in both snapshots with the same outcome. */
  readonly unchanged: readonly ScoreboardDiffCase[];
  /** Added cases whose after outcome is fail. */
  readonly addedFailures: readonly ScoreboardDiffCase[];
  /** Why the verdict blocks, in stable case order; empty when `ok` is true. */
  readonly reasons: readonly string[];
}

/** A before/after comparison of two snapshots. */
export interface ScoreboardDiff {
  readonly before: { readonly label?: string };
  readonly after: { readonly label?: string };
  readonly cases: readonly ScoreboardDiffCase[];
  readonly counts: ScoreboardDiffCounts;
  readonly verdict: ScoreboardVerdict;
}

/** How strict a diff's verdict is. Both defaults are strict. */
export interface ScoreboardCompareOptions {
  /** Treat a case present before and gone after as blocking. Default: true. */
  readonly removedBlocks?: boolean;
  /** Treat a newly added case that fails as blocking. Default: true. */
  readonly addedFailuresBlock?: boolean;
}

const SUITE_ORDER: Readonly<Record<ScoreboardSuite, number>> = { working: 0, holdout: 1 };
const SUITE_NAMES: ReadonlySet<string> = new Set(["working", "holdout"]);

function assertId(id: string): void {
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new TypeError("a scoreboard case id must be a non-empty string");
  }
}

function assertSuite(suite: ScoreboardSuite): void {
  if (!SUITE_NAMES.has(suite)) {
    throw new TypeError(`a scoreboard suite is "working" or "holdout", got ${String(suite)}`);
  }
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function caseKey(c: { readonly suite: ScoreboardSuite; readonly id: string }): string {
  return `${c.suite}\u0000${c.id}`;
}

function compareBySuiteThenId(
  a: { readonly suite: ScoreboardSuite; readonly id: string },
  b: { readonly suite: ScoreboardSuite; readonly id: string },
): number {
  return SUITE_ORDER[a.suite] - SUITE_ORDER[b.suite] || compareText(a.id, b.id);
}

function copyCase(input: ScoreboardCase): ScoreboardCase {
  if (input === null || typeof input !== "object") {
    throw new TypeError("a scoreboard case must be an object");
  }
  assertId(input.id);
  assertSuite(input.suite);
  if (input.outcome !== "pass" && input.outcome !== "fail") {
    throw new TypeError(`a scoreboard outcome is "pass" or "fail", got ${String(input.outcome)}`);
  }
  if (input.detail !== undefined && typeof input.detail !== "string") {
    throw new TypeError("a scoreboard case detail must be a string when given");
  }
  return {
    id: input.id,
    suite: input.suite,
    outcome: input.outcome,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
  };
}

/** A scoreboard a test records deterministic invariant checks into. */
export class Scoreboard {
  /** The name of the snapshot this scoreboard produces. */
  readonly label: string | undefined;
  readonly #cases = new Map<string, ScoreboardCase>();

  constructor(options: ScoreboardOptions = {}) {
    if (options.label !== undefined && typeof options.label !== "string") {
      throw new TypeError("a scoreboard label must be a string when given");
    }
    this.label = options.label;
  }

  /**
   * Run one deterministic invariant check and record its result.
   *
   * `check` is a boolean or a synchronous predicate. A predicate that throws or returns something
   * other than a boolean records a failure whose detail names the error, so one broken check does
   * not hide the rest. A case id cannot be recorded twice within the same suite.
   */
  invariant(
    id: string,
    suite: ScoreboardSuite,
    check: boolean | (() => boolean),
    detail?: string,
  ): this {
    let passed: boolean;
    let why = detail;
    try {
      const value = typeof check === "function" ? check() : check;
      if (typeof value !== "boolean") {
        throw new TypeError(`an invariant check must return a boolean, got ${typeof value}`);
      }
      passed = value;
    } catch (error) {
      passed = false;
      const message = error instanceof Error ? error.message : String(error);
      why = why === undefined ? `check threw: ${message}` : `${why}: check threw: ${message}`;
    }
    return this.record(id, suite, passed, why);
  }

  /** An alias of `invariant`. */
  check(id: string, suite: ScoreboardSuite, check: boolean | (() => boolean), detail?: string): this {
    return this.invariant(id, suite, check, detail);
  }

  /** Record an explicit outcome. */
  record(id: string, suite: ScoreboardSuite, passed: boolean, detail?: string): this {
    assertId(id);
    assertSuite(suite);
    if (typeof passed !== "boolean") {
      throw new TypeError(`a scoreboard record needs a boolean outcome, got ${typeof passed}`);
    }
    if (detail !== undefined && typeof detail !== "string") {
      throw new TypeError("a scoreboard case detail must be a string when given");
    }
    const key = caseKey({ suite, id });
    if (this.#cases.has(key)) {
      throw new Error(`a scoreboard case "${suite}/${id}" was already recorded`);
    }
    this.#cases.set(key, {
      id,
      suite,
      outcome: passed ? "pass" : "fail",
      ...(detail === undefined ? {} : { detail }),
    });
    return this;
  }

  /** Record a passing case. */
  pass(id: string, suite: ScoreboardSuite, detail?: string): this {
    return this.record(id, suite, true, detail);
  }

  /** Record a failing case. */
  fail(id: string, suite: ScoreboardSuite, detail?: string): this {
    return this.record(id, suite, false, detail);
  }

  /** Look up one recorded case. */
  get(id: string, suite: ScoreboardSuite = "working"): ScoreboardCase | undefined {
    const found = this.#cases.get(caseKey({ suite, id }));
    return found === undefined ? undefined : { ...found };
  }

  /** The recorded cases in deterministic order. */
  cases(): readonly ScoreboardCase[] {
    return [...this.#cases.values()].map((entry) => ({ ...entry })).sort(compareBySuiteThenId);
  }

  /** A snapshot of the recorded cases, ready to diff. */
  snapshot(): ScoreboardSnapshot {
    return {
      ...(this.label === undefined ? {} : { label: this.label }),
      cases: this.cases(),
    };
  }
}

interface NormalizedSnapshot {
  readonly label?: string;
  readonly byKey: ReadonlyMap<string, ScoreboardCase>;
}

function normalizeSnapshot(snapshot: ScoreboardSnapshot, side: string): NormalizedSnapshot {
  if (snapshot === null || typeof snapshot !== "object") {
    throw new TypeError(`the ${side} snapshot must be an object`);
  }
  if (snapshot.label !== undefined && typeof snapshot.label !== "string") {
    throw new TypeError(`the ${side} snapshot label must be a string when given`);
  }
  if (!Array.isArray(snapshot.cases)) {
    throw new TypeError(`the ${side} snapshot cases must be an array`);
  }
  const byKey = new Map<string, ScoreboardCase>();
  for (const raw of snapshot.cases) {
    const value = copyCase(raw);
    const key = caseKey(value);
    if (byKey.has(key)) {
      throw new Error(`the ${side} snapshot has more than one case "${value.suite}/${value.id}"`);
    }
    byKey.set(key, value);
  }
  return {
    ...(snapshot.label === undefined ? {} : { label: snapshot.label }),
    byKey,
  };
}

/**
 * Compare two snapshots case by case, in stable suite-then-id order.
 *
 * A regression is a case that passed before and fails after; it always blocks. A removed case
 * blocks unless `removedBlocks` is false, and a newly added failing case blocks unless
 * `addedFailuresBlock` is false. Improvements and added passing cases never block.
 */
export function diffScoreboards(
  before: ScoreboardSnapshot,
  after: ScoreboardSnapshot,
  options: ScoreboardCompareOptions = {},
): ScoreboardDiff {
  const left = normalizeSnapshot(before, "before");
  const right = normalizeSnapshot(after, "after");
  const keys = new Set<string>([...left.byKey.keys(), ...right.byKey.keys()]);
  const cases: ScoreboardDiffCase[] = [];
  for (const key of keys) {
    const earlier = left.byKey.get(key);
    const later = right.byKey.get(key);
    const present = earlier ?? later;
    if (present === undefined) continue;
    let change: ScoreboardChange;
    if (earlier !== undefined && later !== undefined) {
      if (earlier.outcome === later.outcome) change = "unchanged";
      else if (earlier.outcome === "fail" && later.outcome === "pass") change = "improved";
      else change = "regressed";
    } else if (later !== undefined) {
      change = "added";
    } else {
      change = "removed";
    }
    cases.push({
      id: present.id,
      suite: present.suite,
      change,
      ...(earlier === undefined ? {} : { before: earlier.outcome }),
      ...(later === undefined ? {} : { after: later.outcome }),
      ...(earlier?.detail === undefined ? {} : { beforeDetail: earlier.detail }),
      ...(later?.detail === undefined ? {} : { afterDetail: later.detail }),
    });
  }
  cases.sort(compareBySuiteThenId);

  const counts: {
    regressed: number;
    improved: number;
    added: number;
    removed: number;
    unchanged: number;
  } = { regressed: 0, improved: 0, added: 0, removed: 0, unchanged: 0 };
  for (const entry of cases) counts[entry.change] += 1;

  const removedBlocks = options.removedBlocks ?? true;
  const addedFailuresBlock = options.addedFailuresBlock ?? true;
  const regressions = cases.filter((entry) => entry.change === "regressed");
  const improvements = cases.filter((entry) => entry.change === "improved");
  const added = cases.filter((entry) => entry.change === "added");
  const removed = cases.filter((entry) => entry.change === "removed");
  const unchanged = cases.filter((entry) => entry.change === "unchanged");
  const addedFailures = added.filter((entry) => entry.after === "fail");

  const reasons: string[] = [];
  for (const entry of cases) {
    if (entry.change === "regressed") {
      reasons.push(`regressed: ${entry.suite}/${entry.id} (${entry.before ?? "?"} -> ${entry.after ?? "?"})`);
    } else if (entry.change === "removed" && removedBlocks) {
      reasons.push(`removed: ${entry.suite}/${entry.id} (${entry.before ?? "?"})`);
    } else if (entry.change === "added" && addedFailuresBlock && entry.after === "fail") {
      reasons.push(`added failure: ${entry.suite}/${entry.id} (${entry.after ?? "?"})`);
    }
  }

  return {
    before: left.label === undefined ? {} : { label: left.label },
    after: right.label === undefined ? {} : { label: right.label },
    cases,
    counts,
    verdict: {
      ok: reasons.length === 0,
      regressions,
      improvements,
      added,
      removed,
      unchanged,
      addedFailures,
      reasons,
    },
  };
}

/** Render a diff as stable, pretty-printed JSON with a trailing newline. */
export function renderScoreboardJson(diff: ScoreboardDiff): string {
  const payload = {
    before: diff.before.label === undefined ? {} : { label: diff.before.label },
    after: diff.after.label === undefined ? {} : { label: diff.after.label },
    verdict: {
      ok: diff.verdict.ok,
      reasons: [...diff.verdict.reasons],
    },
    counts: {
      regressed: diff.counts.regressed,
      improved: diff.counts.improved,
      added: diff.counts.added,
      removed: diff.counts.removed,
      unchanged: diff.counts.unchanged,
    },
    cases: diff.cases.map((entry) => ({
      suite: entry.suite,
      id: entry.id,
      change: entry.change,
      ...(entry.before === undefined ? {} : { before: entry.before }),
      ...(entry.after === undefined ? {} : { after: entry.after }),
      ...(entry.beforeDetail === undefined ? {} : { beforeDetail: entry.beforeDetail }),
      ...(entry.afterDetail === undefined ? {} : { afterDetail: entry.afterDetail }),
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function oneLine(value: string): string {
  return value.replace(/\r?\n/g, " ");
}

function markdownCell(value: string): string {
  return oneLine(value).replace(/\|/g, "\\|");
}

/** Render a diff as stable Markdown with a trailing newline. */
export function renderScoreboardMarkdown(diff: ScoreboardDiff): string {
  const lines: string[] = [
    "# Scoreboard diff",
    "",
    `Before: ${diff.before.label === undefined ? "(unlabeled)" : oneLine(diff.before.label)}`,
    `After: ${diff.after.label === undefined ? "(unlabeled)" : oneLine(diff.after.label)}`,
    `Verdict: ${diff.verdict.ok ? "PASS" : "FAIL"}`,
    `Counts: regressed ${String(diff.counts.regressed)}, improved ${String(diff.counts.improved)}, ` +
      `added ${String(diff.counts.added)}, removed ${String(diff.counts.removed)}, unchanged ${String(diff.counts.unchanged)}`,
  ];
  if (diff.verdict.reasons.length > 0) {
    lines.push("", "Blocking:");
    for (const reason of diff.verdict.reasons) lines.push(`- ${oneLine(reason)}`);
  }
  lines.push(
    "",
    "| Suite | Case | Change | Before | After | Before detail | After detail |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  if (diff.cases.length === 0) {
    lines.push("", "_No cases._");
  } else {
    for (const entry of diff.cases) {
      lines.push(
        `| ${entry.suite} | ${markdownCell(entry.id)} | ${entry.change} | ${entry.before ?? ""} | ${entry.after ?? ""} | ` +
          `${markdownCell(entry.beforeDetail ?? "")} | ${markdownCell(entry.afterDetail ?? "")} |`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}
