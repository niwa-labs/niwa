import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";

import { modelName } from "@niwa-labs/harness";
import type { ModelName, TurnUsage } from "@niwa-labs/harness";

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

function posInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

export interface ExtractedClaudeUsage {
  readonly usage: TurnUsage;
  readonly totalCostUsd: number | undefined;
}

/**
 * Extract per-turn `TurnUsage` from a Claude Agent SDK `result` message.
 *
 * `result.usage` is per-turn in streaming-input sessions, while `result.total_cost_usd` is a
 * running total across the query, so passing the previous turn's `total_cost_usd` yields the
 * per-turn USD delta without double counting.
 */
export function claudeResultUsage(
  result: SDKResultMessage,
  sessionModel: ModelName | undefined,
  prevTotalCostUsd: number | undefined,
  incomplete: boolean,
): ExtractedClaudeUsage | undefined {
  const rawUsage = (result as { readonly usage?: Record<string, unknown> }).usage;
  if (typeof rawUsage !== "object" || rawUsage === null) return undefined;
  const input = nonNegInt(rawUsage["input_tokens"]);
  const output = nonNegInt(rawUsage["output_tokens"]);
  if (input === undefined || output === undefined) return undefined;

  const cachedRead = nonNegInt(rawUsage["cache_read_input_tokens"]);
  const cachedWrite = nonNegInt(rawUsage["cache_creation_input_tokens"]);
  const total = input + output + (cachedRead ?? 0) + (cachedWrite ?? 0);

  let resolvedModel = sessionModel;
  let contextWindow: number | undefined;
  const modelUsage = (result as { readonly modelUsage?: Record<string, unknown> }).modelUsage;
  if (typeof modelUsage === "object" && modelUsage !== null) {
    const matched = resolvedModel !== undefined ? modelUsage[resolvedModel] : undefined;
    const entries = Object.entries(modelUsage);
    const chosenEntry = matched !== undefined ? [resolvedModel as string, matched] as const : entries[0];
    if (chosenEntry !== undefined) {
      const [key, entry] = chosenEntry;
      if (resolvedModel === undefined && key !== "") resolvedModel = modelName(key);
      if (typeof entry === "object" && entry !== null) {
        contextWindow = posInt((entry as Record<string, unknown>)["contextWindow"]);
      }
    }
  }

  let costUsd: number | undefined;
  let nextTotalCostUsd = prevTotalCostUsd;
  const rawTotalCost = (result as { readonly total_cost_usd?: unknown }).total_cost_usd;
  if (typeof rawTotalCost === "number" && Number.isFinite(rawTotalCost) && rawTotalCost >= 0) {
    costUsd =
      prevTotalCostUsd !== undefined && rawTotalCost >= prevTotalCostUsd
        ? roundUsd(rawTotalCost - prevTotalCostUsd)
        : roundUsd(rawTotalCost);
    nextTotalCostUsd = rawTotalCost;
  }

  const usage: TurnUsage = {
    input,
    output,
    ...(cachedRead === undefined ? {} : { cachedRead }),
    ...(cachedWrite === undefined ? {} : { cachedWrite }),
    total,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(resolvedModel === undefined ? {} : { model: resolvedModel }),
    ...(incomplete ? { incomplete: true } : {}),
    scope: "turn",
  };
  return { usage, totalCostUsd: nextTotalCostUsd };
}
