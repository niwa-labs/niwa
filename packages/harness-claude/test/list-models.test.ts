import { expect, test } from "bun:test";
import type { SDKControlInitializeResponse } from "@anthropic-ai/claude-agent-sdk";

import { Unavailable, harnessId, promptFromText } from "@niwa-labs/harness";
import { claudeCodeControl } from "../src/code/control.ts";
import type { SdkQuery } from "../src/sdk/control.ts";

test("claudeCodeControl.listModels returns canonical opus/sonnet/haiku when cold and marks configured default", async () => {
  const withSonnet = claudeCodeControl({ harness: harnessId("claude-sonnet"), model: "sonnet" });
  const withCustom = claudeCodeControl({ harness: harnessId("claude-custom"), model: "claude-sonnet-4-6" });
  const withNone = claudeCodeControl({ harness: harnessId("claude-none") });

  try {
    expect(await withSonnet.listModels()).toEqual([
      { id: "opus", name: "Claude Opus", provider: "anthropic", reasoning: true },
      { id: "sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true, default: true },
      { id: "haiku", name: "Claude Haiku", provider: "anthropic", reasoning: false },
    ]);

    expect(await withCustom.listModels()).toEqual([
      { id: "opus", name: "Claude Opus", provider: "anthropic", reasoning: true },
      { id: "sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true },
      { id: "haiku", name: "Claude Haiku", provider: "anthropic", reasoning: false },
      { id: "claude-sonnet-4-6", provider: "anthropic", default: true },
    ]);

    expect(await withNone.listModels()).toEqual([
      { id: "opus", name: "Claude Opus", provider: "anthropic", reasoning: true },
      { id: "sonnet", name: "Claude Sonnet", provider: "anthropic", reasoning: true },
      { id: "haiku", name: "Claude Haiku", provider: "anthropic", reasoning: false },
    ]);
  } finally {
    await withSonnet.dispose();
    await withCustom.dispose();
    await withNone.dispose();
  }

  await expect(withSonnet.listModels()).rejects.toBeInstanceOf(Unavailable);
});

test("claudeCodeControl.listModels prioritizes live supportedModels(), caches across close, and falls back if live query errors", async () => {
  let failSupportedModels = false;
  const query: SdkQuery = () => ({
    async *[Symbol.asyncIterator]() {
      await new Promise(() => {});
    },
    initializationResult: async (): Promise<SDKControlInitializeResponse> => ({
      commands: [],
      agents: [],
      output_style: "default",
      available_output_styles: [],
      models: [],
      account: {},
    }),
    supportedModels: async () => {
      if (failSupportedModels) throw new Error("transient sdk failure");
      return [
        {
          value: "default",
          resolvedModel: "claude-opus-4-7",
          displayName: "Claude Opus 4.7",
          description: "Flagship",
          supportsEffort: true,
        },
        {
          value: "sonnet",
          resolvedModel: "claude-sonnet-4-6",
          displayName: "Claude Sonnet 4.6",
          description: "Balanced",
          supportsAdaptiveThinking: true,
        },
      ];
    },
    interrupt: async () => {},
    close: () => {},
  });

  const control = claudeCodeControl({ harness: harnessId("claude-live"), model: "sonnet", query });
  try {
    // Before live session starts: canonical models.
    const cold = await control.listModels();
    expect(cold.map((m) => m.id)).toEqual(["opus", "sonnet", "haiku"]);

    // Live session with failing supportedModels() falls back cleanly to canonical models.
    failSupportedModels = true;
    const { session: id } = await control.start({ prompt: promptFromText("") });
    expect((await control.listModels()).map((m) => m.id)).toEqual(["opus", "sonnet", "haiku"]);

    // Live supportedModels() overrides canonical fallback and is cached after close.
    failSupportedModels = false;
    const live = await control.listModels();
    expect(live).toEqual([
      { id: "claude-opus-4-7", name: "Claude Opus 4.7", provider: "anthropic", reasoning: true, default: true },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic", reasoning: true, default: true },
    ]);

    await control.close(id);
    expect(await control.listModels()).toEqual(live);
  } finally {
    await control.dispose();
  }

  await expect(control.listModels()).rejects.toBeInstanceOf(Unavailable);
});
