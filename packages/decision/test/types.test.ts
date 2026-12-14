import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as ts from "typescript";
import { z } from "zod";

import type { ActionContext } from "@niwa-labs/core";
import type { ScriptClient } from "@niwa-labs/script";

import { bind, decision, llamaServerDecisionEngine, scriptedDecisionEngine } from "../src/index.ts";
import { decide } from "../src/flow.ts";
import { defineDecision } from "../src/records.ts";
import type { Result } from "../src/records.ts";

type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

const review = defineDecision({
  name: "decision.example.review.v1",
  description: "Estimate change risk and select a review path",
  state: z.strictObject({
    summary: z.string().min(1),
    files: z.array(z.string()),
  }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Does this change affect access checks?" },
    route: {
      type: "choice",
      instructions: "Which review is most useful?",
      options: [
        ["schema", "Data model"],
        ["runtime", "Execution"],
        ["both", "Both"],
      ],
    },
    impact: {
      type: "score",
      instructions: "How wide is the impact?",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});

const secondary = defineDecision({
  name: "decision.example.triage.v1",
  description: "Simple binary gate",
  state: z.strictObject({ text: z.string() }),
  questions: {
    escalate: { type: "noul", instructions: "Should a human review this?" },
  },
});

// Compile-time positive assertions exercised whenever tsc checks this file.
export async function _positiveTypeChecks(ctx: ActionContext, niwa: ScriptClient) {
  const state = { summary: "Change validation of grants", files: ["grant.ts"] };
  const fromPlugin = await ctx.step(review.ref, review.input(state));
  const fromWorkflow = await decide(niwa, review, state, { key: "review-v1" });

  type ExpectedResult = Result<typeof review.questions>;
  const _eqPlugin: Assert<Equal<typeof fromPlugin, ExpectedResult>> = true;
  const _eqWorkflow: Assert<Equal<typeof fromWorkflow, ExpectedResult>> = true;
  void _eqPlugin;
  void _eqWorkflow;

  if (fromWorkflow.kind === "scored") {
    const { touchesAuth, route, impact } = fromWorkflow.answers;
    type Keys = keyof typeof fromWorkflow.answers;
    const _eqKeys: Assert<Equal<Keys, "touchesAuth" | "route" | "impact">> = true;
    const _eqChoice: Assert<Equal<typeof route.choice, "schema" | "runtime" | "both">> = true;
    const _eqProbKeys: Assert<Equal<keyof typeof route.probabilities, "schema" | "runtime" | "both">> = true;
    const _eqScoreKeys: Assert<Equal<keyof typeof impact.probabilities, "0" | "1" | "2" | "3">> = true;
    const _eqLegend2: Assert<Equal<(typeof impact.legend)["2"], "Multiple packages">> = true;
    const _eqAnswer: Assert<Equal<typeof touchesAuth.answer, boolean | null>> = true;
    void _eqKeys;
    void _eqChoice;
    void _eqProbKeys;
    void _eqScoreKeys;
    void _eqLegend2;
    void _eqAnswer;
    return {
      yes: touchesAuth.yes,
      conf: touchesAuth.confidence,
      path: route.choice,
      pBoth: route.probabilities.both,
      score: impact.score,
      p2: impact.probabilities["2"],
      label2: impact.legend["2"],
    };
  }
  if (fromWorkflow.reason === "request") {
    return { code: fromWorkflow.diag.code };
  }
  const routeBranch = fromWorkflow.branches.route;
  if (routeBranch.kind === "scored") {
    const choice: "schema" | "runtime" | "both" = routeBranch.value.choice;
    return { advisory: choice };
  }
  return { code: routeBranch.diag.code };
}

export function _mixedBindingsCheck() {
  const local = llamaServerDecisionEngine({
    id: "local",
    model: "model-a",
    revision: "rev-1",
    baseUrl: "http://127.0.0.1:8080",
    maxInFlight: 2,
    timeoutMs: 1000,
    maxStateBytes: 4096,
    contextTokens: 4096,
    template: "qev-labels-v2",
    vision: false,
  });
  const fake = scriptedDecisionEngine(
    {
      id: "fake",
      model: "model-b",
      revision: "rev-2",
      maxInFlight: 1,
      timeoutMs: 1000,
      maxStateBytes: 4096,
      contextTokens: 4096,
    },
    async () => ({ kind: "branches", requests: 1, items: [] }),
  );
  return decision({ bindings: [bind(review, local), bind(secondary, fake)] });
}

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const PKG_ROOT = resolve(import.meta.dir, "..");
const RECORDS_PATH = resolve(import.meta.dir, "../src/records.ts");
const FLOW_PATH = resolve(import.meta.dir, "../src/flow.ts");

function compileSnippetDiagnostics(filePath: string): readonly ts.Diagnostic[] {
  const configPath = join(REPO_ROOT, "tsconfig.base.json");
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error !== undefined) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);
  const program = ts.createProgram([filePath], {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
  });
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile(filePath))
    .filter((d) => d.category === ts.DiagnosticCategory.Error);
}

const HEADER = `
import { z } from "zod";
import type { ScriptClient } from "@niwa-labs/script";
import { defineDecision } from ${JSON.stringify(RECORDS_PATH)};
import type { Question, Result } from ${JSON.stringify(RECORDS_PATH)};
import { decide } from ${JSON.stringify(FLOW_PATH)};

const review = defineDecision({
  name: "decision.example.review.v1",
  description: "Review check",
  state: z.strictObject({ summary: z.string(), files: z.array(z.string()) }),
  questions: {
    touchesAuth: { type: "noul", instructions: "Touches auth?" },
    route: {
      type: "choice",
      instructions: "Route?",
      options: [["schema", "Schema"], ["runtime", "Runtime"], ["both", "Both"]],
    },
    impact: {
      type: "score",
      instructions: "Impact?",
      levels: ["Local", "One package", "Multiple packages", "All installations"],
    },
  },
});
declare const res: Result<typeof review.questions>;
declare const niwa: ScriptClient;
`;

describe("compile-time type contracts", () => {
  test("positive fixture compiles cleanly under strict tsconfig.base.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "niwa-decision-types-ok-"));
    try {
      await symlink(realpathSync(join(PKG_ROOT, "node_modules")), join(dir, "node_modules"), "dir");
      const file = join(dir, "ok.ts");
      await writeFile(
        file,
        `${HEADER}
export async function ok() {
  const r = await decide(niwa, review, { summary: "hi", files: [] }, { key: "k1" });
  if (r.kind === "scored") {
    const p: "schema" | "runtime" | "both" = r.answers.route.choice;
    const l: "Multiple packages" = r.answers.impact.legend["2"];
    const b: number = r.answers.route.probabilities.both;
    const p0: number = r.answers.impact.probabilities["0"];
    return { p, l, b, p0, y: r.answers.touchesAuth.yes };
  }
  if (r.reason === "request") return r.diag.code;
  return r.branches.impact.kind === "scored" ? r.branches.impact.value.score : r.branches.impact.diag.code;
}
`,
      );
      const diags = compileSnippetDiagnostics(file);
      expect(diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("negative fixtures are rejected by TypeScript compiler", async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly code: string }> = [
      {
        name: "reading answers before narrowing kind",
        code: `export const x = res.answers;`,
      },
      {
        name: "reading branches before narrowing reason",
        code: `export const x = res.kind === "abstain" ? res.branches : null;`,
      },
      {
        name: "reading request diag on branches abstain",
        code: `export const x = res.kind === "abstain" && res.reason === "branches" ? res.diag : null;`,
      },
      {
        name: "accessing unknown choice probability key",
        code: `export const x = res.kind === "scored" ? res.answers.route.probabilities.invalid : 0;`,
      },
      {
        name: "narrowing choice union without handling all variants",
        code: `export const x: "schema" | "runtime" = res.kind === "scored" ? res.answers.route.choice : "schema";`,
      },
      {
        name: "accessing out-of-range score index",
        code: `export const x = res.kind === "scored" ? res.answers.impact.probabilities["4"] : 0;`,
      },
      {
        name: "mismatched score legend literal",
        code: `export const x: "Local" = res.kind === "scored" ? res.answers.impact.legend["2"] : "Local";`,
      },
      {
        name: "wrong state shape passed to review.input",
        code: `export const x = review.input({ summary: 123, files: [] });`,
      },
      {
        name: "wrong state shape passed to decide()",
        code: `export const x = decide(niwa, review, { summary: "ok", wrong: true }, { key: "k" });`,
      },
      {
        name: "empty questions object in defineDecision",
        code: `export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "empty",
          state: z.strictObject({ a: z.string() }),
          questions: {},
        });`,
      },
      {
        name: "widened Record<string, Question> dictionary",
        code: `const qs: Record<string, Question> = { a: { type: "noul", instructions: "?" } };
        export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "wide",
          state: z.strictObject({ a: z.string() }),
          questions: qs,
        });`,
      },
      {
        name: "variable string option ID instead of literal",
        code: `const dynId: string = "a";
        export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "dyn",
          state: z.strictObject({ a: z.string() }),
          questions: { q: { type: "choice", instructions: "?", options: [[dynId, "A"], ["b", "B"]] } },
        });`,
      },
      {
        name: "union option ID instead of single literal",
        code: `const unionId = "a" as "a" | "c";
        export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "union",
          state: z.strictObject({ a: z.string() }),
          questions: { q: { type: "choice", instructions: "?", options: [[unionId, "A"], ["b", "B"]] } },
        });`,
      },
      {
        name: "duplicate choice option IDs",
        code: `export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "dup",
          state: z.strictObject({ a: z.string() }),
          questions: { q: { type: "choice", instructions: "?", options: [["dup", "First"], ["dup", "Second"]] } },
        });`,
      },
      {
        name: "widened string[] score levels",
        code: `const levels: [string, string, ...string[]] = ["Low", "High"];
        export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "wide levels",
          state: z.strictObject({ a: z.string() }),
          questions: { q: { type: "score", instructions: "?", levels } },
        });`,
      },
      {
        name: "invalid decision name template",
        code: `export const x = defineDecision({
          name: "invalid.name",
          description: "bad name",
          state: z.strictObject({ a: z.string() }),
          questions: { q: { type: "noul", instructions: "?" } },
        });`,
      },
      {
        name: "transform state schema changes input vs output type",
        code: `export const x = defineDecision({
          name: "decision.a.b.v1",
          description: "transform",
          state: z.string().transform((s) => s.length),
          questions: { q: { type: "noul", instructions: "?" } },
        });`,
      },
    ];

    const dir = await mkdtemp(join(tmpdir(), "niwa-decision-types-neg-"));
    try {
      await symlink(realpathSync(join(PKG_ROOT, "node_modules")), join(dir, "node_modules"), "dir");
      const configPath = join(REPO_ROOT, "tsconfig.base.json");
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);

      const files: Array<{ readonly name: string; readonly path: string }> = [];
      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i]!;
        const filePath = join(dir, `case-${String(i)}.ts`);
        await writeFile(filePath, `${HEADER}\n${c.code}\n`);
        files.push({ name: c.name, path: filePath });
      }

      // Compile all negative fixtures in one shared TypeScript Program for speed & exact isolation.
      const program = ts.createProgram(
        files.map((f) => f.path),
        { ...parsed.options, noEmit: true, skipLibCheck: true },
      );

      for (const f of files) {
        const diags = ts
          .getPreEmitDiagnostics(program, program.getSourceFile(f.path))
          .filter((d) => d.category === ts.DiagnosticCategory.Error);
        const nonModuleErrors = diags.filter((d) => d.code !== 2307);
        expect(diags.some((d) => d.code === 2307), `unexpected TS2307 missing module in case: ${f.name}`).toBe(false);
        expect(nonModuleErrors.length, `expected TS type error for case: ${f.name}`).toBeGreaterThan(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
