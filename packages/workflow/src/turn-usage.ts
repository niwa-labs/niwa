import { UsageAccumulator } from "@niwa-labs/harness";

/**
 * Session references and turn numbers identify a single metered turn, even
 * across an ownership transfer. Keep the cumulative baseline of the session
 * while charging each delta to the run that owned it at its first ending.
 */
export class SessionMeter {
  private readonly turns = new Set<number>();
  private readonly baseline = new UsageAccumulator();

  record(session: string, turn: number, usage: Parameters<UsageAccumulator["add"]>[1] | undefined) {
    if (this.turns.has(turn)) return;
    this.turns.add(turn);
    return { delta: usage && this.baseline.add(session, usage) };
  }
}
