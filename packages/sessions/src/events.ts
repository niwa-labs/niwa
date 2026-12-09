/**
 * Ephemeral in-memory live session event bus.
 *
 * Fans out unified `SessionEvent`s emitted by followed harness control streams to live subscribers
 * (globally, per-session, per-turn, or filtered by event kind) without writing per-event chunks
 * into SQLite `journal.db`.
 */

import type { SessionEvent, SessionEventKind, SessionId } from "@niwa-labs/harness";

import type { SessionRef } from "./identity.ts";

/** Default bounded buffer capacity per `stream()` consumer before oldest events are dropped. */
export const DEFAULT_STREAM_HIGH_WATER_MARK = 1024;

/** One live event observed from a followed harness session. */
export interface LiveSessionEvent {
  readonly session: SessionRef;
  readonly id: SessionId;
  /** Current turn number inside the session when known. */
  readonly turn?: number;
  readonly event: SessionEvent;
}

/** Optional filter restricting which live session events a subscription receives. */
export interface SessionEventFilter {
  /** Only events belonging to this session ref. */
  readonly session?: SessionRef;
  /** Only events belonging to this turn number. */
  readonly turn?: number;
  /** Only events whose `event.kind` is in this list. */
  readonly kinds?: readonly SessionEventKind[];
}

/** Callback invoked synchronously for each matching live event. */
export type SessionEventListener = (entry: LiveSessionEvent) => void;

export interface SessionEventStreamOptions {
  /** Abort signal that ends the stream cleanly when aborted. */
  readonly signal?: AbortSignal;
  /** Maximum buffered events per stream before dropping the oldest entry. Default: `1024`. */
  readonly highWaterMark?: number;
  /** Optional callback invoked when an event is dropped due to hitting `highWaterMark`. */
  readonly onDrop?: (droppedTotal: number) => void;
}

/** Bounded async iterable returned by `SessionEventBus.stream()`. */
export interface SessionEventStream extends AsyncIterable<LiveSessionEvent> {
  /** Total number of oldest events dropped because this stream fell behind `highWaterMark`. */
  readonly dropped: number;
}

interface Subscription {
  readonly listener: SessionEventListener;
  readonly session: SessionRef | undefined;
  readonly turn: number | undefined;
  readonly kinds: ReadonlySet<SessionEventKind> | undefined;
}

function matches(sub: Subscription, entry: LiveSessionEvent): boolean {
  if (sub.session !== undefined && entry.session !== sub.session) return false;
  if (sub.turn !== undefined && entry.turn !== sub.turn) return false;
  if (sub.kinds !== undefined && !sub.kinds.has(entry.event.kind)) return false;
  return true;
}

/**
 * In-memory fan-out bus for live `SessionEvent`s across all followed sessions.
 *
 * Subscriptions are purely ephemeral and forward-only. Errors thrown by one subscriber are
 * isolated and never interrupt the session follower or other subscribers.
 */
export class SessionEventBus {
  readonly #subscriptions = new Set<Subscription>();
  readonly #closers = new Set<() => void>();
  #closed = false;

  /** Number of currently active subscribers. */
  get size(): number {
    return this.#subscriptions.size;
  }

  /** Whether the bus has been closed. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Reopen the bus cleanly if the owning service restarts after `close()`. */
  reopen(): void {
    this.#closed = false;
  }

  /**
   * Subscribe to matching live events. Returns an idempotent unsubscribe function.
   */
  subscribe(listener: SessionEventListener, filter?: SessionEventFilter): () => void {
    if (this.#closed) return () => {};
    const sub: Subscription = {
      listener,
      session: filter?.session,
      turn: filter?.turn,
      kinds: filter?.kinds === undefined ? undefined : new Set(filter.kinds),
    };
    this.#subscriptions.add(sub);
    return () => {
      this.#subscriptions.delete(sub);
    };
  }

  /**
   * Return a bounded `SessionEventStream` yielding matching live events in FIFO order until the
   * bus closes, `options.signal` aborts, or the consumer breaks out of the loop. When the queue
   * reaches `highWaterMark` (default 1024), the oldest buffered event is dropped and `dropped`
   * increments so slow consumers cannot leak unbounded memory.
   */
  stream(filter?: SessionEventFilter, options?: SessionEventStreamOptions): SessionEventStream {
    const highWaterMark = options?.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
    if (!Number.isInteger(highWaterMark) || highWaterMark < 1) {
      throw new TypeError(`stream highWaterMark must be a positive integer, got ${String(highWaterMark)}`);
    }
    const bus = this;
    let dropped = 0;
    return {
      get dropped(): number {
        return dropped;
      },
      async *[Symbol.asyncIterator](): AsyncGenerator<LiveSessionEvent> {
        if (bus.#closed || options?.signal?.aborted) return;
        const queue: LiveSessionEvent[] = [];
        let finished = false;
        let wake: (() => void) | undefined;

        const finish = (): void => {
          if (finished) return;
          finished = true;
          wake?.();
        };

        const unsubscribe = bus.subscribe((entry) => {
          if (queue.length >= highWaterMark) {
            queue.shift();
            dropped += 1;
            if (options?.onDrop !== undefined) {
              try {
                options.onDrop(dropped);
              } catch {
                // Never let a consumer drop hook break publishing.
              }
            }
          }
          queue.push(entry);
          wake?.();
        }, filter);
        bus.#closers.add(finish);

        const signal = options?.signal;
        signal?.addEventListener("abort", finish, { once: true });

        try {
          for (;;) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next;
            } else if (finished) {
              return;
            } else {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              wake = undefined;
            }
          }
        } finally {
          signal?.removeEventListener("abort", finish);
          bus.#closers.delete(finish);
          unsubscribe();
        }
      },
    };
  }

  /** Publish one live event synchronously to every matching subscriber. */
  publish(entry: LiveSessionEvent): void {
    if (this.#closed || this.#subscriptions.size === 0) return;
    for (const sub of [...this.#subscriptions]) {
      if (!matches(sub, entry)) continue;
      try {
        sub.listener(entry);
      } catch {
        // Isolate broken subscribers so the session follower and other listeners continue cleanly.
      }
    }
  }

  /** Close the bus, releasing all subscribers and completing active `stream()` iterators. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#subscriptions.clear();
    const closers = [...this.#closers];
    this.#closers.clear();
    for (const finish of closers) finish();
  }
}
