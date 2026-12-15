import { expect, test } from "bun:test";
import { z } from "zod";

import { action } from "@niwa-labs/core";

import {
  OUTPUT_SCHEMA_HINT,
  describe,
  describeLean,
  resolveDescribeSchemas,
} from "../src/describe.ts";

test("describeLean and describe(source, opts) omit output schemas by default with explicit flag hint", () => {
  const bigOutput = z.object({
    items: z.array(
      z.object({
        id: z.string().describe("Item identifier"),
        summary: z.string().describe("Long output documentation ".repeat(40)),
        payload: z.record(z.string(), z.unknown()).describe("Nested payload ".repeat(20)),
      }),
    ),
  });

  const source = {
    actions: [
      action("demo.inspect", {
        description: "Inspect demo entity.",
        input: z.object({ id: z.string() }),
        output: bigOutput,
        recovery: "repeat",
        effect: "read",
        run: () => ({ items: [] }),
      }),
    ],
    types: [],
  };

  const lean = describeLean(source);
  expect(lean.actions).toHaveLength(1);
  expect(lean.actions[0]?.input).toBeDefined();
  expect(lean.actions[0]?.output).toBeUndefined();
  expect(lean.outputSchemaHint).toBe(OUTPUT_SCHEMA_HINT);
  expect(lean.outputSchemaHint).toContain("includeOutputSchema: true");

  const viaOverload = describe(source, { includeOutputSchema: false });
  expect(viaOverload).toEqual(lean);

  const withOutput = describe(source, { includeOutputSchema: true });
  expect(withOutput.actions[0]?.input).toBeDefined();
  expect(withOutput.actions[0]?.output).toBeDefined();
  expect(withOutput.outputSchemaHint).toBeUndefined();

  // Lean serialized response is substantially smaller than full output-schema response.
  const leanBytes = Buffer.byteLength(JSON.stringify(lean), "utf8");
  const fullBytes = Buffer.byteLength(JSON.stringify(withOutput), "utf8");
  expect(leanBytes).toBeLessThan(fullBytes / 2);
});

test("resolveDescribeSchemas omits output schemas by default unless includeOutputSchema or explicit output requested", () => {
  // Targeted lookup defaults to input-only with hint.
  expect(resolveDescribeSchemas({ hasExplicitTarget: true })).toEqual({
    mode: "input",
    includeInput: true,
    includeOutput: false,
    outputSchemaHint: OUTPUT_SCHEMA_HINT,
  });

  // Explicit includeOutputSchema: true upgrades targeted lookup to both without hint.
  expect(resolveDescribeSchemas({ hasExplicitTarget: true, includeOutputSchema: true })).toEqual({
    mode: "both",
    includeInput: true,
    includeOutput: true,
  });

  // Untargeted default stays none.
  expect(resolveDescribeSchemas({ hasExplicitTarget: false })).toEqual({
    mode: "none",
    includeInput: false,
    includeOutput: false,
  });

  // Explicit schemas/parts override cleanly.
  expect(resolveDescribeSchemas({ schemas: "both" })).toEqual({
    mode: "both",
    includeInput: true,
    includeOutput: true,
  });
  expect(resolveDescribeSchemas({ parts: ["input"] })).toEqual({
    mode: "input",
    includeInput: true,
    includeOutput: false,
    outputSchemaHint: OUTPUT_SCHEMA_HINT,
  });
});
