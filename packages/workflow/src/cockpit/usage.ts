/** Compact token, cache and cost formatting for Cockpit workflow views. */

import { z } from "zod";

export const CockpitUsageTotals = z.object({
  turns: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedRead: z.number().int().nonnegative(),
  cachedWrite: z.number().int().nonnegative(),
  thought: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type CockpitUsageTotals = z.infer<typeof CockpitUsageTotals>;

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(count);
}

export function formatCostUsd(costUsd: number): string {
  if (costUsd <= 0) return "$0";
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  return `$${costUsd.toFixed(2)}`;
}

export function formatUsageCompact(usage: CockpitUsageTotals): string {
  const parts = [`${formatTokens(usage.total)} tok`];
  if (usage.costUsd > 0) parts.push(formatCostUsd(usage.costUsd));
  return parts.join(" · ");
}

export function formatUsageDetail(usage: CockpitUsageTotals): string {
  const parts = [`вход ${formatTokens(usage.input)}`, `выход ${formatTokens(usage.output)}`];
  if (usage.cachedRead > 0) parts.push(`кэш ${formatTokens(usage.cachedRead)}`);
  if (usage.thought > 0) parts.push(`мысли ${formatTokens(usage.thought)}`);
  if (usage.costUsd > 0) parts.push(formatCostUsd(usage.costUsd));
  return parts.join(" · ");
}
