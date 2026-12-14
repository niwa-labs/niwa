import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { toJsonSchema } from "@niwa-labs/core";

import { defineDecision } from "../src/records.ts";

function makeReviewSpec(name: `decision.${string}.v${number}` = "decision.sample.review.v1") {
  return defineDecision({
    name,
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
}

describe("defineDecision spec hashing and validation", () => {
  test("produces deterministic SHA-256 specHash insensitive to key order and descriptions, sensitive to semantics", () => {
    const a = makeReviewSpec();
    const b = defineDecision({
      name: "decision.sample.review.v1",
      description: "Different human description does not change spec semantics hash",
      state: z.strictObject({
        files: z.array(z.string()).describe("Changed file paths"),
        summary: z.string().min(1).describe("Short summary"),
      }),
      questions: {
        impact: {
          type: "score",
          instructions: "How wide is the impact?",
          levels: ["Local", "One package", "Multiple packages", "All installations"],
        },
        route: {
          type: "choice",
          instructions: "Which review is most useful?",
          options: [
            ["schema", "Data model"],
            ["runtime", "Execution"],
            ["both", "Both"],
          ],
        },
        touchesAuth: { type: "noul", instructions: "Does this change affect access checks?" },
      },
    });

    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(b.hash);
    expect(a.ref.internal).toBe(true);
    expect(Object.isFrozen(a.questions)).toBe(true);
    expect(Object.isFrozen(a.questions.route.options)).toBe(true);

    // Changing option order MUST change hash.
    const reorderedChoice = defineDecision({
      name: "decision.sample.review.v1",
      description: "Reordered options",
      state: z.strictObject({ summary: z.string().min(1), files: z.array(z.string()) }),
      questions: {
        touchesAuth: { type: "noul", instructions: "Does this change affect access checks?" },
        route: {
          type: "choice",
          instructions: "Which review is most useful?",
          options: [
            ["runtime", "Execution"],
            ["schema", "Data model"],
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
    expect(reorderedChoice.hash).not.toBe(a.hash);

    // Changing score level label MUST change hash.
    const changedLevel = defineDecision({
      name: "decision.sample.review.v1",
      description: "Changed level",
      state: z.strictObject({ summary: z.string().min(1), files: z.array(z.string()) }),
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
          levels: ["Local", "One package", "Several packages", "All installations"],
        },
      },
    });
    expect(changedLevel.hash).not.toBe(a.hash);

    // Changing version name MUST change hash.
    const v2 = makeReviewSpec("decision.sample.review.v2");
    expect(v2.hash).not.toBe(a.hash);

    // Both input and output schemas convert cleanly to JSON Schema for host catalog describe().
    const inSchema = toJsonSchema(a.ref.input, "input");
    const outSchema = toJsonSchema(a.ref.output, "output");
    expect(inSchema).toBeObject();
    expect(outSchema).toBeObject();
  });

  test("rejects invalid decision names, questions, forbidden keys, and duplicates", () => {
    const state = z.strictObject({ text: z.string() });
    const q = { ok: { type: "noul", instructions: "Is it ok?" } } as const;

    for (const badName of [
      "sample.review.v1",
      "decision.onlyone.v1",
      "decision.sample.review.v0",
      "decision.sample.review.v01",
      "decision.Sample.review.v1",
      "decision.sample.review",
      "decision.sample.bad_seg.v1",
    ]) {
      expect(() =>
        defineDecision({ name: badName as `decision.${string}.v${number}`, description: "d", state, questions: q }),
      ).toThrow();
    }

    expect(() =>
      defineDecision({ name: "decision.a.b.v1", description: "   ", state, questions: q }),
    ).toThrow();

    expect(() =>
      defineDecision({
        name: "decision.a.b.v1",
        description: "d",
        state,
        questions: {} as unknown as typeof q,
      }),
    ).toThrow();

    expect(() =>
      defineDecision({
        name: "decision.a.b.v1",
        description: "d",
        state,
        questions: {
          route: {
            type: "choice",
            instructions: "pick",
            options: [
              ["same", "First"],
              ["same", "Second"],
            ],
          },
        } as unknown as typeof q,
      }),
    ).toThrow(/duplicate option id/);

    expect(() =>
      defineDecision({
        name: "decision.a.b.v1",
        description: "d",
        state,
        questions: {
          constructor: { type: "noul", instructions: "bad key" },
        } as unknown as typeof q,
      }),
    ).toThrow(/must not be "constructor"/);

    expect(() =>
      defineDecision({
        name: "decision.a.b.v1",
        description: "d",
        state,
        questions: {
          route: {
            type: "choice",
            instructions: "pick",
            options: [["prototype", "A"], ["ok", "B"]],
          },
        } as unknown as typeof q,
      }),
    ).toThrow(/must not be "prototype"/);

    expect(() =>
      defineDecision({
        name: "decision.a.b.v1",
        description: "d",
        state,
        questions: {
          q: { type: "score", instructions: "rate", levels: ["Only one"] },
        } as unknown as typeof q,
      }),
    ).toThrow(/at least two/);
  });

  test("rejects non-strict, coerced, transformed, defaulted, refined, and non-JSON state schemas", () => {
    const q = { ok: { type: "noul", instructions: "Ok?" } } as const;
    const reject = (state: z.ZodType<any, any>) =>
      expect(() =>
        defineDecision({
          name: "decision.a.b.v1",
          description: "d",
          state,
          questions: q,
        }),
      ).toThrow();

    // Non-strict objects (top-level and nested)
    reject(z.object({ a: z.string() }));
    reject(z.looseObject({ a: z.string() }));
    reject(z.strictObject({ nested: z.object({ x: z.number() }) }));
    reject(z.strictObject({ list: z.array(z.object({ x: z.number() })) }));

    // Transforms, preprocess, defaults, prefault, catch
    reject(z.strictObject({ a: z.string().transform((s) => s) }));
    reject(z.preprocess((v) => v, z.strictObject({ a: z.string() })));
    reject(z.strictObject({ a: z.string().default("x") }));
    reject(z.strictObject({ a: z.string().prefault("x") }));
    reject(z.strictObject({ a: z.string().catch("x") }));

    // Coercion & string overwrites
    reject(z.strictObject({ a: z.coerce.number() }));
    reject(z.strictObject({ a: z.coerce.string() }));
    reject(z.strictObject({ a: z.string().trim() }));
    reject(z.strictObject({ a: z.string().toLowerCase() }));

    // Custom refinements
    reject(z.strictObject({ a: z.string().refine((s) => s.length > 0) }));
    reject(z.strictObject({ a: z.string().superRefine(() => {}) }));

    // Non-JSON types & non-finite literals & misplaced optional
    reject(z.strictObject({ d: z.date() }));
    reject(z.strictObject({ b: z.bigint() }));
    reject(z.strictObject({ s: z.symbol() }));
    reject(z.strictObject({ u: z.unknown() }));
    reject(z.strictObject({ a: z.any() }));
    reject(z.strictObject({ m: z.map(z.string(), z.number()) }));
    reject(z.strictObject({ bad: z.literal(Number.NaN) }));
    reject(z.strictObject({ bad: z.literal(Number.POSITIVE_INFINITY) }));
    reject(z.strictObject({ arr: z.array(z.string().optional()) }));
    reject(z.string().optional());
  });

  test("accepts rich strict JSON-compatible state schemas and validates spec.input()", () => {
    const rich = defineDecision({
      name: "decision.sample.rich.v1",
      description: "Rich state schema",
      state: z
        .strictObject({
          id: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/),
          count: z.number().int().min(0).max(100),
          ratio: z.number().min(0).max(1),
          flag: z.boolean(),
          note: z.string().nullable(),
          tag: z.enum(["a", "b"]).optional(),
          kind: z.literal("item"),
          pair: z.tuple([z.string(), z.number()]),
          meta: z.record(z.string(), z.number()),
          variant: z.discriminatedUnion("t", [
            z.strictObject({ t: z.literal("x"), v: z.string() }),
            z.strictObject({ t: z.literal("y"), n: z.number() }),
          ]),
        })
        .readonly(),
      questions: { ok: { type: "noul", instructions: "Ok?" } },
    });

    const input = rich.input({
      id: "abc-1",
      count: 3,
      ratio: 0.5,
      flag: true,
      note: null,
      kind: "item",
      pair: ["k", 1],
      meta: { a: 2 },
      variant: { t: "x", v: "hi" },
    });
    expect(input.specHash).toBe(rich.hash);
    expect(() => rich.input({ ...(input.state as Record<string, unknown>), extra: 1 } as never)).toThrow();
    expect(() =>
      rich.ref.input.parse({
        specHash: "0".repeat(64),
        state: input.state,
      }),
    ).toThrow();
  });

  test("output schema accepts valid JSON results and rejects mathematically inconsistent or malformed payloads", () => {
    const review = makeReviewSpec();
    const meta = {
      specHash: review.hash,
      engineId: "local",
      model: "model-x",
      revision: "rev-1",
      provider: "llama-server" as const,
      elapsedMs: 120,
      dispatch: "per-question" as const,
      requests: 3,
    };
    const goodDiag = {
      ms: 40,
      httpStatus: 200,
      evidence: { kind: "token" as const, allowedTokenMass: 0.9, selected: "A", topCount: 20 },
    };

    const validScored = {
      meta,
      kind: "scored" as const,
      answers: {
        touchesAuth: { type: "noul" as const, yes: 0.75, no: 0.25, answer: true, confidence: 0.5 },
        route: {
          type: "choice" as const,
          choice: "schema" as const,
          probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 },
          confidence: 0.5,
        },
        impact: {
          type: "score" as const,
          score: 1.75,
          probabilities: { "0": 0.1, "1": 0.3, "2": 0.35, "3": 0.25 },
          legend: {
            "0": "Local" as const,
            "1": "One package" as const,
            "2": "Multiple packages" as const,
            "3": "All installations" as const,
          },
          confidence: 0.05,
        },
      },
      diagnostics: {
        touchesAuth: goodDiag,
        route: goodDiag,
        impact: goodDiag,
      },
    };

    // Valid scored survives JSON round-trip.
    const roundTripped = JSON.parse(JSON.stringify(validScored)) as unknown;
    expect(review.ref.output.parse(roundTripped)).toEqual(validScored);

    // Valid branches abstain.
    const validBranchesAbstain = {
      meta,
      kind: "abstain" as const,
      reason: "branches" as const,
      branches: {
        touchesAuth: { kind: "scored" as const, value: validScored.answers.touchesAuth, diag: goodDiag },
        route: { kind: "abstain" as const, diag: { ms: 40, code: "ambiguous" as const } },
        impact: { kind: "scored" as const, value: validScored.answers.impact, diag: goodDiag },
      },
    };
    expect(review.ref.output.parse(validBranchesAbstain)).toEqual(validBranchesAbstain);

    // Valid request abstain.
    const validReqAbstain = {
      meta: { ...meta, requests: 0 },
      kind: "abstain" as const,
      reason: "request" as const,
      diag: { ms: 1, code: "circuit_open" as const },
    };
    expect(review.ref.output.parse(validReqAbstain)).toEqual(validReqAbstain);

    // Corrupted payloads MUST be rejected.
    const invalidCases: Array<[string, unknown]> = [
      ["specHash mismatch", { ...validScored, meta: { ...meta, specHash: "f".repeat(64) } }],
      [
        "noul sum != 1",
        {
          ...validScored,
          answers: { ...validScored.answers, touchesAuth: { type: "noul", yes: 0.8, no: 0.3, answer: true, confidence: 0.6 } },
        },
      ],
      [
        "noul wrong boolean answer",
        {
          ...validScored,
          answers: { ...validScored.answers, touchesAuth: { type: "noul", yes: 0.75, no: 0.25, answer: false, confidence: 0.5 } },
        },
      ],
      [
        "noul tie must have null answer",
        {
          ...validScored,
          answers: { ...validScored.answers, touchesAuth: { type: "noul", yes: 0.5, no: 0.5, answer: true, confidence: 0 } },
        },
      ],
      [
        "noul wrong confidence",
        {
          ...validScored,
          answers: { ...validScored.answers, touchesAuth: { type: "noul", yes: 0.75, no: 0.25, answer: true, confidence: 0.75 } },
        },
      ],
      [
        "choice wrong winner",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            route: { type: "choice", choice: "runtime", probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 }, confidence: 0.5 },
          },
        },
      ],
      [
        "choice tied maximum cannot be scored",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            route: { type: "choice", choice: "schema", probabilities: { schema: 0.45, runtime: 0.45, both: 0.1 }, confidence: 0 },
          },
        },
      ],
      [
        "choice wrong sum",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            route: { type: "choice", choice: "schema", probabilities: { schema: 0.7, runtime: 0.2, both: 0.2 }, confidence: 0.5 },
          },
        },
      ],
      [
        "choice wrong confidence",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            route: { type: "choice", choice: "schema", probabilities: { schema: 0.7, runtime: 0.2, both: 0.1 }, confidence: 0.7 },
          },
        },
      ],
      [
        "score wrong expected value",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            impact: { ...validScored.answers.impact, score: 2.0 },
          },
        },
      ],
      [
        "score wrong legend label",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            impact: {
              ...validScored.answers.impact,
              legend: { ...validScored.answers.impact.legend, "2": "Wrong label" },
            },
          },
        },
      ],
      [
        "score wrong confidence",
        {
          ...validScored,
          answers: {
            ...validScored.answers,
            impact: { ...validScored.answers.impact, confidence: 0.2 },
          },
        },
      ],
      [
        "branches abstain with zero abstained branches",
        {
          meta,
          kind: "abstain",
          reason: "branches",
          branches: {
            touchesAuth: { kind: "scored", value: validScored.answers.touchesAuth, diag: goodDiag },
            route: { kind: "scored", value: validScored.answers.route, diag: goodDiag },
            impact: { kind: "scored", value: validScored.answers.impact, diag: goodDiag },
          },
        },
      ],
      [
        "abstained branch carrying illegal value field",
        {
          meta,
          kind: "abstain",
          reason: "branches",
          branches: {
            touchesAuth: { kind: "abstain", value: validScored.answers.touchesAuth, diag: { ms: 10, code: "timeout" } },
            route: { kind: "scored", value: validScored.answers.route, diag: goodDiag },
            impact: { kind: "scored", value: validScored.answers.impact, diag: goodDiag },
          },
        },
      ],
      [
        "extra unknown key on answers",
        {
          ...validScored,
          answers: { ...validScored.answers, sneaky: true },
        },
      ],
    ];

    for (const [label, payload] of invalidCases) {
      expect(() => review.ref.output.parse(payload), `should reject: ${label}`).toThrow();
    }
  });
});
