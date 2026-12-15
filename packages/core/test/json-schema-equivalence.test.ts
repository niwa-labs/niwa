import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  Address,
  QuestionSchema,
  actionName,
  agentSignature,
  compactJsonSchema,
  deduplicateSchemaDefs,
  formatParamsSignature,
  toJsonSchema,
} from "@niwa-labs/core";
import type { JsonSchema } from "@niwa-labs/core";

/** Assert `z.fromJSONSchema(raw)` and `z.fromJSONSchema(compacted)` accept and reject identical inputs. */
function assertZodEquivalence(raw: JsonSchema, compacted: JsonSchema, samples: readonly unknown[]): void {
  const rawValidator = z.fromJSONSchema(raw as Parameters<typeof z.fromJSONSchema>[0]);
  const compactValidator = z.fromJSONSchema(compacted as Parameters<typeof z.fromJSONSchema>[0]);
  for (const sample of samples) {
    const rawOk = rawValidator.safeParse(sample).success;
    const compactOk = compactValidator.safeParse(sample).success;
    expect(compactOk, `mismatch for sample ${JSON.stringify(sample)}`).toBe(rawOk);
  }
}

describe("compactJsonSchema keyword-vs-data position safety and equivalence", () => {
  test("never corrupts user properties named title, description, $schema, $id, propertyNames, const, enum, or type", () => {
    const trickyZod = z.strictObject({
      title: z.string().min(1),
      description: z.string(),
      $schema: z.string().url(),
      $id: z.string().min(1),
      propertyNames: z.string(),
      const: z.string(),
      type: z.enum(["a", "b"]),
      enum: z.array(z.string()),
      default: z.number().int(),
      examples: z.array(z.string()).optional(),
    });

    const raw = toJsonSchema(trickyZod, "input");
    const snapshot = JSON.stringify(raw);
    const compacted = compactJsonSchema(raw);

    // Input schema was never mutated.
    expect(JSON.stringify(raw)).toBe(snapshot);
    // Root $schema stripped, but user property "$schema" and "propertyNames" preserved!
    expect(compacted["$schema"]).toBeUndefined();
    const props = compacted["properties"] as Record<string, Record<string, unknown>>;
    expect(props["title"]).toEqual({ type: "string", minLength: 1 });
    expect(props["description"]).toEqual({ type: "string" });
    expect(props["$schema"]).toEqual({ type: "string", format: "uri" });
    expect(props["$id"]).toEqual({ type: "string", minLength: 1 });
    expect(props["propertyNames"]).toEqual({ type: "string" });
    expect(props["const"]).toEqual({ type: "string" });
    expect(props["type"]).toEqual({ enum: ["a", "b"] });
    expect(props["enum"]).toEqual({ type: "array", items: { type: "string" } });
    expect(props["default"]).toEqual({ type: "integer", minimum: -9007199254740991, maximum: 9007199254740991 });

    const validBase = {
      title: "Doc",
      description: "Desc",
      $schema: "https://example.com/s.json",
      $id: "id-1",
      propertyNames: "keys",
      const: "literal",
      type: "a",
      enum: ["x"],
      default: 42,
    };

    assertZodEquivalence(raw, compacted, [
      validBase,
      { ...validBase, examples: ["e1"] },
      { ...validBase, $schema: "not-a-url" },
      { ...validBase, $schema: 123 },
      { ...validBase, propertyNames: 99 },
      { ...validBase, title: "" },
      { ...validBase, type: "c" },
      { ...validBase, extraField: true },
      {},
    ]);
  });

  test("never strips keys inside data positions: const, enum, default, examples, and extension metadata", () => {
    const literalPayload = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/literal",
      type: "string",
      const: "hello",
      enum: ["a", "b"],
      propertyNames: { type: "string" },
      title: "Literal Title",
      description: "Literal Desc",
    };

    const raw: JsonSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/root",
      type: "object",
      properties: {
        exactDoc: {
          type: "object",
          const: literalPayload,
        },
        enumDocs: {
          enum: [literalPayload, { $schema: "v2", propertyNames: { type: "string" } }],
        },
        withDefault: {
          type: "object",
          default: literalPayload,
          examples: [literalPayload],
          additionalProperties: true,
        },
        nested: {
          type: "object",
          properties: {
            $schema: { type: "string", const: "v1" },
            propertyNames: { type: "string" },
          },
          required: ["$schema", "propertyNames"],
          additionalProperties: false,
        },
      },
      required: ["exactDoc"],
      additionalProperties: false,
      "x-meta": {
        $schema: "keep-extension",
        propertyNames: { type: "string" },
      },
    };

    const compacted = compactJsonSchema(raw);
    expect(compacted["$schema"]).toBeUndefined();
    expect(compacted["$id"]).toBeUndefined();
    expect(compacted["x-meta"]).toEqual({
      $schema: "keep-extension",
      propertyNames: { type: "string" },
    });

    const props = compacted["properties"] as Record<string, Record<string, unknown>>;
    // Redundant outer `type: "object"` next to object `const` is stripped, while literal `const` is 100% untouched!
    expect(props["exactDoc"]).toEqual({ const: literalPayload });
    expect(props["enumDocs"]).toEqual({
      enum: [literalPayload, { $schema: "v2", propertyNames: { type: "string" } }],
    });
    expect(props["withDefault"]?.["default"]).toEqual(literalPayload);
    expect(props["withDefault"]?.["examples"]).toEqual([literalPayload]);
    expect((props["nested"]?.["properties"] as Record<string, unknown>)?.["$schema"]).toEqual({ const: "v1" });
    expect((props["nested"]?.["properties"] as Record<string, unknown>)?.["propertyNames"]).toEqual({ type: "string" });

    // Mutating returned data must not affect input (pure deep clone).
    (props["exactDoc"]?.["const"] as Record<string, unknown>)["title"] = "MUTATED";
    expect(literalPayload.title).toBe("Literal Title");
  });

  test("preserves non-redundant type beside mismatched const and handles tricky nested anyOf/$defs equivalence", () => {
    // Integer type with non-integer float const is unsatisfiable: stripping `type: "integer"` would wrongly accept 1.5!
    const impossible: JsonSchema = { type: "integer", const: 1.5 };
    expect(compactJsonSchema(impossible)).toEqual({ type: "integer", const: 1.5 });

    // Complex nested Zod schema with Address, QuestionSchema, anyOf, records, tuples, and $defs.
    const complexZod = z.strictObject({
      mode: z.enum(["fast", "thorough"]),
      version: z.literal(2),
      from: Address.describe("Sender"),
      to: Address.describe("Recipient"),
      primary: QuestionSchema.describe("Primary"),
      fallback: QuestionSchema.describe("Fallback").optional(),
      tags: z.record(z.string(), z.union([z.string(), z.number().int()])),
      nested: z.union([
        z.strictObject({ kind: z.literal("a"), title: z.string(), description: z.string().optional() }),
        z.strictObject({ kind: z.literal("b"), $schema: z.string(), count: z.number().int().min(0) }),
      ]),
    });

    const raw = toJsonSchema(complexZod, "input");
    const compacted = compactJsonSchema(raw);
    expect((compacted["$defs"] as Record<string, unknown>)?.["Address"]).toBeDefined();
    expect((compacted["$defs"] as Record<string, unknown>)?.["QuestionSchema"]).toBeDefined();

    const validAddr = { kind: "owner" as const };
    const validQ = { kind: "confirm" as const, prompt: "Proceed?" };
    assertZodEquivalence(raw, compacted, [
      {
        mode: "fast",
        version: 2,
        from: validAddr,
        to: { kind: "agent", name: "rin" },
        primary: validQ,
        tags: { env: "prod", retries: 3 },
        nested: { kind: "a", title: "Hello" },
      },
      {
        mode: "thorough",
        version: 2,
        from: validAddr,
        to: validAddr,
        primary: validQ,
        fallback: { kind: "text", prompt: "Why?" },
        tags: {},
        nested: { kind: "b", $schema: "custom", count: 0 },
      },
      // Invalid cases that must be rejected identically
      { mode: "invalid", version: 2, from: validAddr, to: validAddr, primary: validQ, tags: {}, nested: { kind: "a", title: "x" } },
      { mode: "fast", version: 3, from: validAddr, to: validAddr, primary: validQ, tags: {}, nested: { kind: "a", title: "x" } },
      { mode: "fast", version: 2, from: { kind: "unknown" }, to: validAddr, primary: validQ, tags: {}, nested: { kind: "a", title: "x" } },
      { mode: "fast", version: 2, from: validAddr, to: validAddr, primary: validQ, tags: { bad: 1.5 }, nested: { kind: "a", title: "x" } },
      { mode: "fast", version: 2, from: validAddr, to: validAddr, primary: validQ, tags: {}, nested: { kind: "b", count: 1 } },
      { mode: "fast", version: 2, from: validAddr, to: validAddr, primary: validQ, tags: {}, nested: { kind: "b", $schema: "x", count: -1 } },
    ]);
  });

  test("deduplicateSchemaDefs lifts shared $defs and inline subschemas across tools while avoiding local name collisions", () => {
    const toolA = compactJsonSchema(
      toJsonSchema(z.strictObject({ from: Address, to: Address }), "input"),
    );
    // Tool B uses Address only once (inline, not locally hoisted) plus its own local def named Shared1.
    const toolB: JsonSchema = {
      ...compactJsonSchema(toJsonSchema(z.strictObject({ target: Address }), "input")),
      $defs: {
        Shared1: { type: "object", properties: { uniqueB: { type: "boolean" } }, required: ["uniqueB"] },
      },
    };
    const toolCBase = compactJsonSchema(
      toJsonSchema(z.strictObject({ q1: QuestionSchema, q2: QuestionSchema }), "input"),
    );
    const toolC: JsonSchema = {
      ...toolCBase,
      properties: {
        ...(toolCBase["properties"] as Record<string, JsonSchema>),
        extra: { $ref: "#/$defs/LocalConflict" },
      },
      $defs: {
        ...((toolCBase["$defs"] as Record<string, JsonSchema>) ?? {}),
        LocalConflict: { type: "object", properties: { uniqueC: { type: "number" } }, required: ["uniqueC"] },
      },
    };
    const toolD = compactJsonSchema(toJsonSchema(z.strictObject({ ask: QuestionSchema }), "input"));
    const toolBWithConflict: JsonSchema = {
      ...toolB,
      $defs: {
        ...((toolB["$defs"] as Record<string, JsonSchema>) ?? {}),
        LocalConflict: { type: "object", properties: { uniqueB: { type: "boolean" } }, required: ["uniqueB"] },
      },
    };

    const deduped = deduplicateSchemaDefs([toolA, toolBWithConflict, toolC, toolD]);
    expect(deduped.defs).toBeDefined();
    expect(deduped.defs?.["Address"]).toBeDefined();
    expect(deduped.defs?.["QuestionSchema"]).toBeDefined();
    // Tool A's local $defs was emptied and removed cleanly.
    expect(deduped.schemas[0]?.["$defs"]).toBeUndefined();
    // Tool B & C kept their colliding non-shared `LocalConflict` defs locally without collision!
    expect((deduped.schemas[1]?.["$defs"] as Record<string, unknown>)?.["LocalConflict"]).toBeDefined();
    expect((deduped.schemas[2]?.["$defs"] as Record<string, unknown>)?.["LocalConflict"]).toBeDefined();
    // Serialized batch with deduplicated defs is substantially smaller than raw batch.
    const beforeBytes = Buffer.byteLength(JSON.stringify([toolA, toolBWithConflict, toolC, toolD]), "utf8");
    const afterBytes = Buffer.byteLength(JSON.stringify({ schemas: deduped.schemas, $defs: deduped.defs }), "utf8");
    expect(afterBytes).toBeLessThan(beforeBytes * 0.65);
  });
});

describe("agentSignature deterministic compact formatter", () => {
  test("formats required vs optional params, enums, literals, nested keys, non-identifier keys, effect, and recovery", () => {
    const input = compactJsonSchema(
      toJsonSchema(
        z.object({
          optFirst: z.enum(["a", "b", "c"]).optional(),
          session: z.union([z.string(), z.object({ harness: z.string(), native: z.string() })]),
          operation: z.string(),
          mode: z.literal("sync"),
          limit: z.number().int().optional(),
          "$schema": z.string().optional(),
          "foo-bar": z.boolean().optional(),
        }),
        "input",
      ),
    );
    const sig1 = agentSignature({
      name: actionName("session.turn-wait"),
      description: "Wait for a tracked session turn handle to settle.",
      effect: "read",
      recovery: "repeat",
      input,
    });
    const sig2 = agentSignature({
      name: actionName("session.turn-wait"),
      description: "Wait for a tracked session turn handle to settle.",
      effect: "read",
      recovery: "repeat",
      input,
    });

    // Deterministic
    expect(sig1).toBe(sig2);
    // Required params precede optional params; enums, literals, nested keys, and quoted keys rendered cleanly.
    expect(sig1).toBe(
      'session.turn-wait(session: string|{harness:string,native:string}, operation: string, mode: "sync", optFirst?: "a"|"b"|"c", limit?: int, $schema?: string, "foo-bar"?: bool) [read, repeat] — Wait for a tracked session turn handle to settle.',
    );
  });

  test("handles empty input, wrapped scalar input, tagged unions, and cyclic $ref safely", () => {
    expect(
      agentSignature({
        name: actionName("demo.ping"),
        description: "Ping host.",
        effect: "read",
        recovery: "repeat",
        input: { type: "object", properties: {} },
      }),
    ).toBe("demo.ping() [read, repeat] — Ping host.");

    expect(formatParamsSignature({ type: "string" })).toBe("(input: string)");

    const addrSig = formatParamsSignature(
      compactJsonSchema(toJsonSchema(z.object({ to: Address }), "input")),
    );
    expect(addrSig).toContain("to: {kind:");
    expect(addrSig.length).toBeLessThan(120);

    const cyclic: JsonSchema = {
      type: "object",
      properties: { root: { $ref: "#/$defs/Node" } },
      required: ["root"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            children: { type: "array", items: { $ref: "#/$defs/Node" } },
          },
          required: ["name"],
        },
      },
    };
    const cyclicSig = formatParamsSignature(cyclic);
    expect(cyclicSig).toBe("(root: {name:string,children?:Node[]})");
  });
});
