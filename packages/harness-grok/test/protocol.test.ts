import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { grokOutputSchema, parseAnswerJson } from "../src/control.ts";
import {
  belongsToSession,
  effortOptionOf,
  extractTurnUsage,
  mcpServersOf,
  modelOptionOf,
  recordModelContextWindows,
} from "../src/protocol.ts";

describe("protocol helpers", () => {
  test("extractTurnUsage parses Grok PromptResponse._meta.usage and costUsdTicks", () => {
    const windows = new Map<string, number>();
    const current = recordModelContextWindows(
      {
        currentModelId: "grok-4.6",
        availableModels: [
          { modelId: "grok-4.6", _meta: { totalContextTokens: 500_000 } },
          { modelId: "grok-4.5", _meta: { totalContextTokens: 500_000 } },
        ],
      },
      windows,
    );
    expect(current).toBe("grok-4.6");
    expect(windows.get("grok-4.6")).toBe(500_000);

    const usage = extractTurnUsage(
      {
        modelId: "grok-4.6",
        inputTokens: 21095,
        outputTokens: 165,
        usage: {
          inputTokens: 21095,
          outputTokens: 165,
          totalTokens: 21260,
          cachedReadTokens: 1200,
          cacheCreationTokens: 300,
          reasoningTokens: 150,
          costUsdTicks: 146_812_000,
        },
      },
      windows,
    );

    expect(usage).toEqual({
      input: 21095,
      output: 165,
      cachedRead: 1200,
      cachedWrite: 300,
      thought: 150,
      total: 21260,
      contextWindow: 500_000,
      costUsd: 0.0146812,
      model: "grok-4.6" as NonNullable<typeof usage>["model"],
      scope: "turn",
    });
  });

  test("extractTurnUsage falls back to top-level camelCase keys when usage object is absent", () => {
    const usage = extractTurnUsage(
      {
        modelId: "grok-4.5",
        inputTokens: 100,
        outputTokens: 25,
        cachedReadTokens: 10,
        reasoningTokens: 5,
      },
      new Map([["grok-4.5", 500_000]]),
    );
    expect(usage).toMatchObject({
      input: 100,
      output: 25,
      cachedRead: 10,
      thought: 5,
      total: 125,
      contextWindow: 500_000,
      scope: "turn",
    });
  });

  test("modelOptionOf and effortOptionOf parse Grok configOptions", () => {
    const config = [
      {
        id: "model",
        category: "model",
        currentValue: "grok-4.6",
        options: [
          { value: "grok-4.6", name: "Grok 4.6" },
          { value: "grok-4.5", name: "Grok 4.5" },
        ],
      },
      {
        id: "reasoning_effort",
        category: "thought_level",
        currentValue: "high",
        options: [
          { value: "xhigh", name: "Extra High" },
          { value: "high", name: "High" },
          { value: "medium", name: "Medium" },
          { value: "low", name: "Low" },
        ],
      },
    ];
    expect(modelOptionOf(config)).toEqual({
      id: "model",
      category: "model",
      currentValue: "grok-4.6",
      values: ["grok-4.6", "grok-4.5"],
    });
    expect(effortOptionOf(config)).toEqual({
      id: "reasoning_effort",
      category: "thought_level",
      currentValue: "high",
      values: ["xhigh", "high", "medium", "low"],
    });
  });

  test("belongsToSession handles standard and xAI extension notification envelopes", () => {
    expect(
      belongsToSession(
        { method: "session/update", params: { sessionId: "s1", update: {} } },
        "s1",
      ),
    ).toBe(true);
    expect(
      belongsToSession(
        { method: "_x.ai/session_notification", params: { sessionId: "s1", update: {} } },
        "s1",
      ),
    ).toBe(true);
    expect(
      belongsToSession(
        {
          method: "_x.ai/session_notification",
          params: { params: { sessionId: "s1", update: {} } },
        },
        "s1",
      ),
    ).toBe(true);
    expect(
      belongsToSession(
        { method: "_x.ai/session/update", params: { sessionId: "s2", update: {} } },
        "s1",
      ),
    ).toBe(false);
  });

  test("mcpServersOf converts env record to ACP pair list", () => {
    expect(
      mcpServersOf([
        {
          name: "niwa",
          command: "bun",
          args: ["mcp.ts"],
          env: { NIWA_HOME: "/tmp/h", FOO: "bar" },
        },
      ]),
    ).toEqual([
      {
        name: "niwa",
        command: "bun",
        args: ["mcp.ts"],
        env: [
          { name: "NIWA_HOME", value: "/tmp/h" },
          { name: "FOO", value: "bar" },
        ],
      },
    ]);
  });

  test("grokOutputSchema closes objects and wraps non-object schemas", () => {
    const obj = grokOutputSchema(z.object({ code: z.string(), count: z.number() }));
    expect(obj.wrapped).toBe(false);
    expect(obj.outputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      required: ["code", "count"],
    });
    expect("$schema" in obj.outputSchema).toBe(false);

    const prim = grokOutputSchema(z.string());
    expect(prim.wrapped).toBe(true);
    expect(prim.outputSchema).toEqual({
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
      additionalProperties: false,
    });
  });

  test("parseAnswerJson handles plain and fenced JSON", () => {
    expect(parseAnswerJson('{"a":1}')).toEqual({ a: 1 });
    expect(parseAnswerJson("```json\n{\"a\":2}\n```")).toEqual({ a: 2 });
    expect(parseAnswerJson("not json")).toBeUndefined();
  });
});
