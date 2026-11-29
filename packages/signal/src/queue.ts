/**
 * Bounded FIFO queue with explicit overflow policy and drop telemetry.
 *
 * Uses a ring buffer for O(1) push and shift without shifting arrays.
 */

/** What happens when pushing into a full queue. */
export type QueueOverflowPolicy = "drop-oldest" | "drop-newest";

/** Telemetry payload reported whenever an item is dropped. */
export interface QueueDropEvent<T> {
  readonly policy: QueueOverflowPolicy;
  readonly totalDropped: number;
  readonly capacity: number;
  readonly item: T;
}

/** Configuration for `BoundedQueue`. */
export interface BoundedQueueOptions<T> {
  readonly capacity: number;
  readonly policy?: QueueOverflowPolicy;
  readonly onDrop?: (event: QueueDropEvent<T>) => void;
}

/** A fixed-capacity FIFO queue that never grows unboundedly and tracks every drop. */
export class BoundedQueue<T> {
  readonly capacity: number;
  readonly policy: QueueOverflowPolicy;
  private readonly onDrop?: (event: QueueDropEvent<T>) => void;
  private readonly buffer: Array<T | undefined>;
  private head = 0;
  private tail = 0;
  private count = 0;
  private dropCount = 0;

  constructor(options: BoundedQueueOptions<T>) {
    if (!Number.isInteger(options.capacity) || options.capacity < 1) {
      throw new RangeError(`BoundedQueue capacity must be a positive integer, got ${String(options.capacity)}`);
    }
    this.capacity = options.capacity;
    this.policy = options.policy ?? "drop-oldest";
    this.onDrop = options.onDrop;
    this.buffer = new Array<T | undefined>(this.capacity);
  }

  /** Number of items currently buffered. */
  get size(): number {
    return this.count;
  }

  /** Cumulative number of items dropped since creation. */
  get dropped(): number {
    return this.dropCount;
  }

  /**
   * Push `item` into the queue.
   *
   * Returns `true` when `item` is stored (including when `"drop-oldest"` evicts the head),
   * and `false` when `"drop-newest"` drops `item`.
   */
  push(item: T): boolean {
    if (this.count === this.capacity) {
      if (this.policy === "drop-newest") {
        this.dropCount += 1;
        this.onDrop?.({
          policy: this.policy,
          totalDropped: this.dropCount,
          capacity: this.capacity,
          item,
        });
        return false;
      }
      const evicted = this.buffer[this.head] as T;
      this.buffer[this.head] = undefined;
      this.head = (this.head + 1) % this.capacity;
      this.count -= 1;
      this.dropCount += 1;
      this.onDrop?.({
        policy: this.policy,
        totalDropped: this.dropCount,
        capacity: this.capacity,
        item: evicted,
      });
    }
    this.buffer[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count += 1;
    return true;
  }

  /** Remove and return the oldest item, or `undefined` when empty. */
  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.buffer[this.head];
    this.buffer[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count -= 1;
    return item;
  }

  /** Inspect the oldest item without removing it. */
  peek(): T | undefined {
    return this.count === 0 ? undefined : this.buffer[this.head];
  }

  /** Remove and return every buffered item in FIFO order. */
  drain(): T[] {
    const items: T[] = [];
    while (this.count > 0) {
      const next = this.shift();
      if (next !== undefined) items.push(next);
    }
    return items;
  }

  /** Drop all buffered items without counting them as overflow drops. */
  clear(): void {
    this.buffer.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }
}
