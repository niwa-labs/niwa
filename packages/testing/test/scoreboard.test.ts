import { expect, test } from "bun:test";

import { Scoreboard, diffScoreboards, renderScoreboardJson, renderScoreboardMarkdown } from "../src/index.ts";
import type { ScoreboardSnapshot, ScoreboardSuite } from "../src/index.ts";

test("a scoreboard records deterministic invariant checks tagged working or holdout", () => {
  const board = new Scoreboard({ label: "baseline" });
  expect(board.check("sums add up", "working", () => 1 + 1 === 2)).toBe(board);
  board.invariant("boundary rejects empty", "working", () => {
    throw new Error("boundary missing");
  });
  board.pass("stable order", "holdout", "sorted keys");
  board.fail("strict verdict", "holdout");

  expect(board.snapshot()).toEqual({
    label: "baseline",
    cases: [
      { id: "boundary rejects empty", suite: "working", outcome: "fail", detail: "check threw: boundary missing" },
      { id: "sums add up", suite: "working", outcome: "pass" },
      { id: "stable order", suite: "holdout", outcome: "pass", detail: "sorted keys" },
      { id: "strict verdict", suite: "holdout", outcome: "fail" },
    ],
  });
});

test("a thrown invariant keeps the caller's detail and names the error", () => {
  const board = new Scoreboard();
  board.invariant(
    "parse",
    "working",
    () => {
      throw new Error("bad input");
    },
    "first parse",
  );
  expect(board.snapshot().cases).toEqual([
    { id: "parse", suite: "working", outcome: "fail", detail: "first parse: check threw: bad input" },
  ]);
});

test("a scoreboard rejects duplicate ids within a suite and invalid tags", () => {
  const board = new Scoreboard();
  board.pass("same", "working");
  expect(() => board.pass("same", "working")).toThrow(/already recorded/);
  board.pass("same", "holdout");
  expect(board.snapshot().cases.map((entry) => `${entry.suite}/${entry.id}`)).toEqual([
    "working/same",
    "holdout/same",
  ]);
  expect(board.get("same", "working")?.outcome).toBe("pass");
  expect(board.get("missing", "working")).toBeUndefined();
  expect(() => board.pass("", "working")).toThrow(TypeError);
  expect(() => board.pass("id", "unknown" as ScoreboardSuite)).toThrow(TypeError);
  expect(() => board.record("other", "working", "pass" as unknown as boolean)).toThrow(TypeError);
});

test("diffScoreboards classifies improved, regressed, added, removed and unchanged cases per suite", () => {
  const before = new Scoreboard({ label: "before" });
  before.pass("kept", "working", "still good");
  before.pass("broken", "working");
  before.fail("fixed", "working", "was failing");
  before.pass("holdout guard", "holdout");
  before.pass("gone", "holdout", "removed on purpose");
  before.fail("still failing", "holdout");

  const after = new Scoreboard({ label: "after" });
  after.pass("kept", "working", "still good");
  after.fail("broken", "working", "regressed detail");
  after.pass("fixed", "working", "now passes");
  after.fail("holdout guard", "holdout", "overfit");
  after.fail("still failing", "holdout");
  after.pass("brand new", "working");
  after.fail("new broken", "holdout");

  const diff = diffScoreboards(before.snapshot(), after.snapshot());
  expect(diff.before).toEqual({ label: "before" });
  expect(diff.after).toEqual({ label: "after" });
  expect(diff.counts).toEqual({ regressed: 2, improved: 1, added: 2, removed: 1, unchanged: 2 });
  expect(diff.cases.map((entry) => [entry.suite, entry.id, entry.change])).toEqual([
    ["working", "brand new", "added"],
    ["working", "broken", "regressed"],
    ["working", "fixed", "improved"],
    ["working", "kept", "unchanged"],
    ["holdout", "gone", "removed"],
    ["holdout", "holdout guard", "regressed"],
    ["holdout", "new broken", "added"],
    ["holdout", "still failing", "unchanged"],
  ]);

  const find = (suite: ScoreboardSuite, id: string): unknown =>
    diff.cases.find((entry) => entry.suite === suite && entry.id === id);
  expect(find("working", "broken")).toEqual({
    id: "broken",
    suite: "working",
    change: "regressed",
    before: "pass",
    after: "fail",
    afterDetail: "regressed detail",
  });
  expect(find("working", "fixed")).toEqual({
    id: "fixed",
    suite: "working",
    change: "improved",
    before: "fail",
    after: "pass",
    beforeDetail: "was failing",
    afterDetail: "now passes",
  });
  expect(find("holdout", "gone")).toEqual({
    id: "gone",
    suite: "holdout",
    change: "removed",
    before: "pass",
    beforeDetail: "removed on purpose",
  });
  expect(find("working", "brand new")).toEqual({
    id: "brand new",
    suite: "working",
    change: "added",
    after: "pass",
  });
});

test("the strict verdict fails any regression and reports improvements and additions", () => {
  const baseline = new Scoreboard({ label: "baseline" });
  baseline.pass("stable", "working");
  baseline.pass("guard", "holdout");
  baseline.fail("repair", "working");
  const before = baseline.snapshot();

  const better = new Scoreboard({ label: "better" });
  better.pass("stable", "working");
  better.pass("guard", "holdout");
  better.pass("repair", "working");
  better.pass("extra", "working");
  const improved = diffScoreboards(before, better.snapshot());
  expect(improved.verdict.ok).toBe(true);
  expect(improved.verdict.improvements.map((entry) => entry.id)).toEqual(["repair"]);
  expect(improved.verdict.added.map((entry) => entry.id)).toEqual(["extra"]);
  expect(improved.verdict.reasons).toEqual([]);

  const regressedWorking = new Scoreboard({ label: "regressed working" });
  regressedWorking.fail("stable", "working");
  regressedWorking.pass("guard", "holdout");
  regressedWorking.fail("repair", "working");
  const workingRegression = diffScoreboards(before, regressedWorking.snapshot());
  expect(workingRegression.verdict.ok).toBe(false);
  expect(workingRegression.verdict.regressions.map((entry) => entry.id)).toEqual(["stable"]);
  expect(workingRegression.verdict.reasons).toEqual(["regressed: working/stable (pass -> fail)"]);

  const regressedHoldout = new Scoreboard({ label: "regressed holdout" });
  regressedHoldout.pass("stable", "working");
  regressedHoldout.fail("guard", "holdout");
  regressedHoldout.pass("repair", "working");
  const holdoutRegression = diffScoreboards(before, regressedHoldout.snapshot());
  expect(holdoutRegression.verdict.ok).toBe(false);
  expect(holdoutRegression.verdict.reasons).toEqual(["regressed: holdout/guard (pass -> fail)"]);
});

test("added failures and removed cases are explicit and policy-controlled", () => {
  const baseline = new Scoreboard({ label: "baseline" });
  baseline.pass("kept", "working");
  baseline.pass("gone", "holdout");
  const before = baseline.snapshot();

  const removed = new Scoreboard({ label: "removed" });
  removed.pass("kept", "working");
  const removedDiff = diffScoreboards(before, removed.snapshot());
  expect(removedDiff.verdict.ok).toBe(false);
  expect(removedDiff.verdict.removed.map((entry) => entry.id)).toEqual(["gone"]);
  expect(removedDiff.verdict.reasons).toEqual(["removed: holdout/gone (pass)"]);
  expect(diffScoreboards(before, removed.snapshot(), { removedBlocks: false }).verdict.ok).toBe(true);

  const broken = new Scoreboard({ label: "broken" });
  broken.pass("kept", "working");
  broken.pass("gone", "holdout");
  broken.fail("new check", "working");
  const addedDiff = diffScoreboards(before, broken.snapshot());
  expect(addedDiff.verdict.ok).toBe(false);
  expect(addedDiff.verdict.added.map((entry) => entry.id)).toEqual(["new check"]);
  expect(addedDiff.verdict.addedFailures.map((entry) => entry.id)).toEqual(["new check"]);
  expect(addedDiff.verdict.reasons).toEqual(["added failure: working/new check (fail)"]);
  expect(diffScoreboards(before, broken.snapshot(), { addedFailuresBlock: false }).verdict.ok).toBe(true);
});

test("moving a case to another suite is shown as a removal and an addition", () => {
  const before = new Scoreboard();
  before.pass("same", "working");
  const after = new Scoreboard();
  after.pass("same", "holdout");
  const diff = diffScoreboards(before.snapshot(), after.snapshot());
  expect(diff.cases.map((entry) => [entry.suite, entry.id, entry.change])).toEqual([
    ["working", "same", "removed"],
    ["holdout", "same", "added"],
  ]);
  expect(diff.verdict.ok).toBe(false);
});

test("diffing rejects malformed snapshots and duplicate suite cases", () => {
  expect(() =>
    diffScoreboards(
      {
        cases: [
          { id: "a", suite: "working", outcome: "pass" },
          { id: "a", suite: "working", outcome: "fail" },
        ],
      },
      { cases: [] },
    ),
  ).toThrow(/more than one case/);
  expect(() =>
    diffScoreboards({ cases: [] }, { cases: [{ id: "a", suite: "working", outcome: "maybe" as never }] }),
  ).toThrow(TypeError);
  expect(() => diffScoreboards({ cases: [] }, { cases: [{ id: "", suite: "working", outcome: "pass" }] })).toThrow(
    TypeError,
  );
});

test("JSON and Markdown output keep a stable order when the input case order changes", () => {
  const beforeA: ScoreboardSnapshot = {
    label: "before",
    cases: [
      { id: "z", suite: "working", outcome: "pass" },
      { id: "a", suite: "holdout", outcome: "fail" },
    ],
  };
  const beforeB: ScoreboardSnapshot = { ...beforeA, cases: [...beforeA.cases].reverse() };
  const afterA: ScoreboardSnapshot = {
    label: "after",
    cases: [
      { id: "z", suite: "working", outcome: "fail" },
      { id: "a", suite: "holdout", outcome: "fail" },
      { id: "m", suite: "working", outcome: "pass" },
    ],
  };
  const afterB: ScoreboardSnapshot = { ...afterA, cases: [...afterA.cases].reverse() };

  const left = diffScoreboards(beforeA, afterA);
  const right = diffScoreboards(beforeB, afterB);
  expect(renderScoreboardJson(right)).toBe(renderScoreboardJson(left));
  expect(renderScoreboardMarkdown(right)).toBe(renderScoreboardMarkdown(left));
  expect(left.cases.map((entry) => `${entry.suite}/${entry.id}`)).toEqual([
    "working/m",
    "working/z",
    "holdout/a",
  ]);
});

test("JSON diff output carries labels, verdict, counts and case changes", () => {
  const beforeEntries = new Scoreboard({ label: "before" });
  beforeEntries.pass("beta", "working");
  beforeEntries.pass("alpha", "working");
  beforeEntries.pass("guard", "holdout");
  const afterEntries = new Scoreboard({ label: "after" });
  afterEntries.fail("beta", "working", "broke");
  afterEntries.pass("alpha", "working");
  afterEntries.pass("guard", "holdout");
  afterEntries.pass("added", "holdout");

  const diff = diffScoreboards(beforeEntries.snapshot(), afterEntries.snapshot());
  const json = renderScoreboardJson(diff);
  expect(JSON.parse(json)).toEqual({
    before: { label: "before" },
    after: { label: "after" },
    verdict: { ok: false, reasons: ["regressed: working/beta (pass -> fail)"] },
    counts: { regressed: 1, improved: 0, added: 1, removed: 0, unchanged: 2 },
    cases: [
      { suite: "working", id: "alpha", change: "unchanged", before: "pass", after: "pass" },
      { suite: "working", id: "beta", change: "regressed", before: "pass", after: "fail", afterDetail: "broke" },
      { suite: "holdout", id: "added", change: "added", after: "pass" },
      { suite: "holdout", id: "guard", change: "unchanged", before: "pass", after: "pass" },
    ],
  });
  expect(json.endsWith("\n")).toBe(true);
  expect(renderScoreboardJson(diffScoreboards(beforeEntries.snapshot(), afterEntries.snapshot()))).toBe(json);
});

test("Markdown diff output is deterministic, escapes table text and shows the strict verdict", () => {
  const before = new Scoreboard({ label: "baseline" });
  before.pass("same", "working");
  before.pass("pipe|case", "working", "line one\nline two");
  const after = new Scoreboard({ label: "candidate" });
  after.pass("same", "working");
  after.fail("pipe|case", "working", "line one\nline two");

  const diff = diffScoreboards(before.snapshot(), after.snapshot());
  expect(renderScoreboardMarkdown(diff)).toBe(
    [
      "# Scoreboard diff",
      "",
      "Before: baseline",
      "After: candidate",
      "Verdict: FAIL",
      "Counts: regressed 1, improved 0, added 0, removed 0, unchanged 1",
      "",
      "Blocking:",
      "- regressed: working/pipe|case (pass -> fail)",
      "",
      "| Suite | Case | Change | Before | After | Before detail | After detail |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| working | pipe\\|case | regressed | pass | fail | line one line two | line one line two |",
      "| working | same | unchanged | pass | pass |  |  |",
      "",
    ].join("\n"),
  );

  const passing = renderScoreboardMarkdown(diffScoreboards(after.snapshot(), after.snapshot()));
  expect(passing).toContain("Verdict: PASS");
  expect(passing).not.toContain("Blocking:");
});

test("Markdown output handles an empty diff", () => {
  const diff = diffScoreboards({ cases: [] }, { cases: [] });
  expect(diff.verdict.ok).toBe(true);
  const markdown = renderScoreboardMarkdown(diff);
  expect(markdown).toContain("Verdict: PASS");
  expect(markdown).toContain("_No cases._");
  expect(markdown).toContain("Before: (unlabeled)");
  expect(markdown).toContain("After: (unlabeled)");
});
