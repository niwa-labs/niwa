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

function cumulativeDelta(current: number, prev: number): number {
  return current < prev ? current : current - prev;
}

function cumulativeCostDelta(current: number, prev: number): number {
  return current < prev ? current : roundUsd(current - prev);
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
    const prev = this.#cumulative.get(sessionKey);
    let delta: NumericUsage;
    if (usage.scope === "cumulative") {
      if (prev === undefined) {
        delta = current;
        this.#cumulative.set(sessionKey, current);
      } else {
        const input = cumulativeDelta(current.input, prev.input);
        const output = cumulativeDelta(current.output, prev.output);
        const cachedRead = cumulativeDelta(current.cachedRead, prev.cachedRead);
        const cachedWrite = cumulativeDelta(current.cachedWrite, prev.cachedWrite);
        const thought = cumulativeDelta(current.thought, prev.thought);
        const total =
          usage.total === undefined
            ? input + output + cachedRead + cachedWrite + thought
            : cumulativeDelta(current.total, prev.total);
        const tokenReset =
          current.input < prev.input ||
          current.output < prev.output ||
          current.cachedRead < prev.cachedRead ||
          current.cachedWrite < prev.cachedWrite ||
          current.thought < prev.thought ||
          current.total < prev.total;
        const costUsd =
          usage.costUsd === undefined
            ? 0
            : cumulativeCostDelta(current.costUsd, prev.costUsd);
        delta = { input, output, cachedRead, cachedWrite, thought, total, costUsd };
        this.#cumulative.set(sessionKey, {
          ...current,
          costUsd: usage.costUsd === undefined ? (tokenReset ? 0 : prev.costUsd) : current.costUsd,
        });
      }
    } else {
      delta = current;
      // Advance the session's cumulative baseline so a subsequent cumulative snapshot does not
      // double-count earlier per-turn usage on mixed-scope sessions.
      this.#cumulative.set(
        sessionKey,
        prev === undefined
          ? current
          : {
              input: prev.input + current.input,
              output: prev.output + current.output,
              cachedRead: prev.cachedRead + current.cachedRead,
              cachedWrite: prev.cachedWrite + current.cachedWrite,
              thought: prev.thought + current.thought,
              total: prev.total + current.total,
              costUsd: roundUsd(prev.costUsd + current.costUsd),
            },
      );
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
