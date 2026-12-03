/**
 * Deterministic replay settle-order gate for concurrent workflow branches.
 *
 * When parallel branches (`Promise.all`, `parallel`, `scope`, `race`) replay cached steps from a
 * previous run, wall-clock completion order differs from declaration order. Without ordering,
 * post-join steps or `Promise.race` winners can diverge on replay. `ReplaySettleOrder` releases
 * cached step resolutions strictly in ascending `settledSeq` order while never blocking live
 * steps, unsequenced steps, or skipped branches forever.
 */

/** Accepted inputs for constructing a {@link ReplaySettleOrder}. */
export type ReplaySettleInput =
  | ReadonlyMap<string, number>
  | ReadonlyArray<readonly [string, number]>
  | ReadonlyArray<{ readonly key: string; readonly settledSeq: number }>
  | readonly string[];

/** Configuration for {@link ReplaySettleOrder}. */
export interface ReplaySettleOrderOptions {
  /**
   * Maximum milliseconds a parked cached step waits behind an unarrived earlier `settledSeq`
   * before the scheduler advances past missing steps to prevent deadlock.
   * Pass `null` or `Infinity` to disable automatic unblocking. Defaults to `50`.
   */
  readonly deadlockTimeoutMs?: number | null;
}

const DEFAULT_DEADLOCK_TIMEOUT_MS = 50;

function normalizeOrder(input: ReplaySettleInput | undefined): {
  order: readonly string[];
  seqByKey: ReadonlyMap<string, number>;
} {
  if (input === undefined) {
    return { order: [], seqByKey: new Map() };
  }
  if (Array.isArray(input) && (input.length === 0 || typeof input[0] === "string")) {
    const order: string[] = [];
    const seen = new Set<string>();
    const seqByKey = new Map<string, number>();
    for (const item of input as readonly string[]) {
      if (seen.has(item)) continue;
      seen.add(item);
      seqByKey.set(item, order.length + 1);
      order.push(item);
    }
    return { order, seqByKey };
  }

  const entries: Array<{ key: string; seq: number; index: number }> = [];
  const raw =
    input instanceof Map
      ? [...input.entries()]
      : (input as ReadonlyArray<readonly [string, number] | { readonly key: string; readonly settledSeq: number }>);

  raw.forEach((entry, index) => {
    const key = Array.isArray(entry) ? entry[0] : (entry as { key: string }).key;
    const seq = Array.isArray(entry) ? entry[1] : (entry as { settledSeq: number }).settledSeq;
    if (typeof key === "string" && typeof seq === "number" && Number.isFinite(seq)) {
      entries.push({ key, seq, index });
    }
  });

  entries.sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.index - b.index));

  const order: string[] = [];
  const seqByKey = new Map<string, number>();
  for (const entry of entries) {
    if (seqByKey.has(entry.key)) continue;
    seqByKey.set(entry.key, entry.seq);
    order.push(entry.key);
  }
  return { order, seqByKey };
}

/**
 * Coordinates the microtask release order of cached workflow steps during replay according to
 * their recorded `settledSeq` from the prior run.
 */
export class ReplaySettleOrder {
  private readonly order: readonly string[];
  private readonly seqByKey: ReadonlyMap<string, number>;
  private readonly position: ReadonlyMap<string, number>;
  private readonly deadlockTimeoutMs: number | null;

  private cursor = 0;
  private readonly parked = new Map<string, Array<() => void>>();
  private readonly skipped = new Set<string>();
  private queue: Array<() => void> = [];
  private flushing = false;
  private opened = false;
  private deadlockTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(settledSeq?: ReplaySettleInput, options: ReplaySettleOrderOptions = {}) {
    const normalized = normalizeOrder(settledSeq);
    this.order = normalized.order;
    this.seqByKey = normalized.seqByKey;
    const position = new Map<string, number>();
    this.order.forEach((key, index) => position.set(key, index));
    this.position = position;
    this.deadlockTimeoutMs =
      options.deadlockTimeoutMs === undefined ? DEFAULT_DEADLOCK_TIMEOUT_MS : options.deadlockTimeoutMs;
  }

  /** Create an empty settle-order gate that releases all calls immediately. */
  static empty(options?: ReplaySettleOrderOptions): ReplaySettleOrder {
    return new ReplaySettleOrder(undefined, options);
  }

  /** Build a settle-order gate from step records carrying optional `settledSeq` values. */
  static fromSteps(
    steps: Iterable<{ readonly key: string; readonly settledSeq?: number }>,
    options?: ReplaySettleOrderOptions,
  ): ReplaySettleOrder {
    const entries: Array<readonly [string, number]> = [];
    for (const step of steps) {
      if (step.settledSeq !== undefined && Number.isFinite(step.settledSeq)) {
        entries.push([step.key, step.settledSeq]);
      }
    }
    return new ReplaySettleOrder(entries, options);
  }

  /** Recorded step keys ordered by ascending `settledSeq`. */
  recorded(): readonly string[] {
    return this.order;
  }

  /** 0-based position of `key` in the recorded settle order, or `undefined` if unrecorded. */
  positionOf(key: string): number | undefined {
    return this.position.get(key);
  }

  /** Recorded `settledSeq` of `key`, or `undefined` if unrecorded. */
  settledSeqOf(key: string): number | undefined {
    return this.seqByKey.get(key);
  }

  /** Number of currently parked keys waiting for an earlier `settledSeq`. */
  pendingCount(): number {
    return this.parked.size;
  }

  /** Whether {@link open} has permanently opened the gate. */
  isOpened(): boolean {
    return this.opened;
  }

  /**
   * Gate a cached step callback `release` behind earlier recorded `settledSeq` steps.
   * Steps without a recorded `settledSeq` (live or unsequenced), steps already passed by the
   * cursor, or any step after {@link open} are released immediately without blocking.
   */
  hold(key: string, release: () => void): void {
    const at = this.position.get(key);
    if (this.opened || at === undefined || at < this.cursor) {
      release();
      return;
    }
    const waiting = this.parked.get(key);
    if (waiting !== undefined) waiting.push(release);
    else this.parked.set(key, [release]);
    this.pump();
  }

  /**
   * Return a Promise that resolves with `produce()` once `key` reaches its turn in `settledSeq`
   * order. Live or unrecorded keys resolve without waiting for earlier cached keys.
   */
  settle<T>(key: string, produce: () => T | PromiseLike<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.hold(key, () => {
        try {
          resolve(produce());
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  /** Convenience wrapper for resolving a cached step `value` in deterministic `settledSeq` order. */
  resolve<T>(key: string, value: T): Promise<T> {
    return this.settle(key, () => value);
  }

  /** Convenience wrapper for rejecting a cached failed step in deterministic `settledSeq` order. */
  reject(key: string, error: unknown): Promise<never> {
    return this.settle(key, () => {
      throw error;
    });
  }

  /**
   * Mark a recorded key as skipped or re-executing live so parked steps with higher `settledSeq`
   * advance immediately instead of waiting for it.
   */
  skip(key: string): boolean {
    if (this.opened) return false;
    const at = this.position.get(key);
    if (at === undefined || at < this.cursor || this.parked.has(key)) return false;
    this.skipped.add(key);
    this.pump();
    return true;
  }

  /**
   * Unblock stalled parked steps by advancing the cursor past leading unarrived keys to the
   * earliest parked step, releasing contiguous parked steps in `settledSeq` order.
   */
  flushStalled(): number {
    this.clearDeadlockTimer();
    if (this.opened || this.parked.size === 0) return 0;
    let earliest = this.order.length;
    for (const key of this.parked.keys()) {
      const at = this.position.get(key);
      if (at !== undefined && at >= this.cursor && at < earliest) {
        earliest = at;
      }
    }
    if (earliest >= this.order.length) return 0;
    const before = this.cursor;
    this.cursor = earliest;
    this.pump();
    return this.cursor - before;
  }

  /**
   * Permanently open the gate and release every parked step in `settledSeq` order.
   * Intended for run settlement/cancellation so no in-process promise can remain suspended.
   */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.clearDeadlockTimer();
    this.flush();
    for (let i = this.cursor; i < this.order.length; i++) {
      const key = this.order[i];
      if (key === undefined) continue;
      const releases = this.parked.get(key);
      if (releases === undefined) continue;
      this.parked.delete(key);
      for (const release of releases) release();
    }
    this.cursor = this.order.length;
    const leftovers = [...this.parked.values()].flat();
    this.parked.clear();
    for (const release of leftovers) release();
  }

  private enqueue(release: () => void): void {
    this.queue.push(release);
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.flushing = false;
    const batch = this.queue;
    this.queue = [];
    for (const release of batch) release();
  }

  private pump(): void {
    let advanced = false;
    while (this.cursor < this.order.length) {
      const key = this.order[this.cursor];
      if (key === undefined) break;
      if (this.skipped.has(key) && !this.parked.has(key)) {
        this.skipped.delete(key);
        this.cursor++;
        advanced = true;
        continue;
      }
      const releases = this.parked.get(key);
      if (releases === undefined) break;
      this.parked.delete(key);
      this.skipped.delete(key);
      this.cursor++;
      advanced = true;
      for (const release of releases) this.enqueue(release);
    }
    this.syncDeadlockTimer(advanced);
  }

  private syncDeadlockTimer(advanced: boolean): void {
    if (
      this.opened ||
      this.parked.size === 0 ||
      this.deadlockTimeoutMs === null ||
      !Number.isFinite(this.deadlockTimeoutMs)
    ) {
      this.clearDeadlockTimer();
      return;
    }
    if (!advanced && this.deadlockTimer !== undefined) return;
    this.clearDeadlockTimer();
    const timer = setTimeout(() => {
      this.deadlockTimer = undefined;
      this.flushStalled();
    }, Math.max(0, this.deadlockTimeoutMs));
    timer.unref?.();
    this.deadlockTimer = timer;
  }

  private clearDeadlockTimer(): void {
    if (this.deadlockTimer !== undefined) {
      clearTimeout(this.deadlockTimer);
      this.deadlockTimer = undefined;
    }
  }
}
