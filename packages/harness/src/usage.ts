/**
 * Shared token, cache, and cost aggregation over `TurnUsage` payloads.
 *
 * Handles both per-turn deltas (`scope: "turn"` or omitted) and cumulative session totals
 * (`scope: "cumulative"`), avoiding double-counting when a harness reports running totals.
 */

import { z } from "zod";

import type { TurnUsage } from "./control.ts";

/** Aggregated token, cache, and USD spend totals across turns that reported usage. */
export const UsageTotalsSchema = z.object({
  turns: z.number().int().nonnegative(),
  input: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
  cachedRead: z.number().int().nonnegative(),
  cachedWrite: z.number().int().nonnegative(),
  thought: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
});
export type UsageTotals = z.output<typeof UsageTotalsSchema>;

interface NumericUsage {
  input: number;
  output: number;
  cachedRead: number;
  cachedWrite: number;
  thought: number;
  total: number;
  costUsd: number;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000_000) / 1_000_000_000;
}

function normalizedUsage(usage: TurnUsage): NumericUsage {
  const cachedRead = usage.cachedRead ?? 0;
  const cachedWrite = usage.cachedWrite ?? 0;
  const thought = usage.thought ?? 0;
  const total = usage.total ?? usage.input + usage.output + cachedRead + cachedWrite + thought;
  return {
    input: usage.input,
    output: usage.output,
    cachedRead,
    cachedWrite,
    thought,
    total,
    costUsd: usage.costUsd ?? 0,
  };
}

/**
 * Stateful accumulator that folds `TurnUsage` records (per-turn or cumulative per session) into
 * clean `UsageTotals`.
 */
export class UsageAccumulator {
  #turns = 0;
  #input = 0;
  #output = 0;
  #cachedRead = 0;
  #cachedWrite = 0;
  #thought = 0;
  #total = 0;
  #costUsd = 0;
  readonly #cumulative = new Map<string, NumericUsage>();

  /** Number of turns with usage absorbed so far. */
  get turns(): number {
    return this.#turns;
  }

  /**
   * Absorb one `TurnUsage` record belonging to `sessionKey`.
   * Returns the incremental delta added to this accumulator.
   */
  add(sessionKey: string, usage: TurnUsage): UsageTotals {
    const current = normalizedUsage(usage);
    let delta: NumericUsage;
    if (usage.scope === "cumulative") {
      const prev = this.#cumulative.get(sessionKey);
      delta =
        prev === undefined
          ? current
          : {
              input: Math.max(0, current.input - prev.input),
              output: Math.max(0, current.output - prev.output),
              cachedRead: Math.max(0, current.cachedRead - prev.cachedRead),
              cachedWrite: Math.max(0, current.cachedWrite - prev.cachedWrite),
              thought: Math.max(0, current.thought - prev.thought),
              total: Math.max(0, current.total - prev.total),
              costUsd: Math.max(0, roundUsd(current.costUsd - prev.costUsd)),
            };
      this.#cumulative.set(sessionKey, current);
    } else {
      delta = current;
    }
    this.#turns += 1;
    this.#input += delta.input;
    this.#output += delta.output;
    this.#cachedRead += delta.cachedRead;
    this.#cachedWrite += delta.cachedWrite;
    this.#thought += delta.thought;
    this.#total += delta.total;
    this.#costUsd = roundUsd(this.#costUsd + delta.costUsd);
    return { turns: 1, ...delta };
  }

  /** Add already-computed totals into this accumulator. */
  addTotals(totals: UsageTotals): void {
    if (totals.turns === 0) return;
    this.#turns += totals.turns;
    this.#input += totals.input;
    this.#output += totals.output;
    this.#cachedRead += totals.cachedRead;
    this.#cachedWrite += totals.cachedWrite;
    this.#thought += totals.thought;
    this.#total += totals.total;
    this.#costUsd = roundUsd(this.#costUsd + totals.costUsd);
  }

  /** Snapshot the accumulated totals, or `undefined` if no turn reported usage. */
  snapshot(): UsageTotals | undefined {
    if (this.#turns === 0) return undefined;
    return {
      turns: this.#turns,
      input: this.#input,
      output: this.#output,
      cachedRead: this.#cachedRead,
      cachedWrite: this.#cachedWrite,
      thought: this.#thought,
      total: this.#total,
      costUsd: this.#costUsd,
    };
  }
}
