/**
 * Shared fan-out and early-event buffer for `SessionControl.life(id)`.
 *
 * A control side emits signs of life from its own transport or process loop. Because the first
 * turn begins inside `start` before the caller holds the session id, non-activity events emitted
 * before the first watcher attaches are buffered up to a bounded limit and replayed once to that
 * first watcher. After a watcher has attached, no further early buffering happens.
 */

import type { SessionEvent } from "./events.ts";

/** Default maximum number of pre-watch events retained before the oldest is dropped. */
export const DEFAULT_LIFE_BUFFER_LIMIT = 64;

/** Callback invoked with each `SessionEvent`, or `undefined` when the hub closes. */
export type LifeEventWatcher = (event: SessionEvent | undefined) => void;

export interface LifeEventHubOptions {
  /** Maximum pre-watch events retained. Default: `DEFAULT_LIFE_BUFFER_LIMIT` (64). */
  readonly bufferLimit?: number;
  /** Whether `"activity"` events are buffered before the first watcher attaches. Default: `false`. */
  readonly bufferActivity?: boolean;
}

/** Fan-out hub backing `SessionControl.life(id)` streams. */
export class LifeEventHub {
  readonly #bufferLimit: number;
  readonly #bufferActivity: boolean;
  readonly #watchers = new Set<LifeEventWatcher>();
  #unwatched: SessionEvent[] | undefined = [];
  #closed = false;

  constructor(options: LifeEventHubOptions = {}) {
    const limit = options.bufferLimit ?? DEFAULT_LIFE_BUFFER_LIMIT;
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError(`LifeEventHub bufferLimit must be a non-negative integer, got ${String(limit)}`);
    }
    this.#bufferLimit = limit;
    this.#bufferActivity = options.bufferActivity ?? false;
  }

  /** Whether the hub has been closed. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Number of currently attached live watchers. */
  get watcherCount(): number {
    return this.#watchers.size;
  }

  /** Number of pre-watch events still waiting for the first watcher. */
  get bufferedCount(): number {
    return this.#unwatched?.length ?? 0;
  }

  /**
   * Emit a sign of life to all current watchers, or buffer it if no watcher has attached yet.
   * Calls after `close()` are ignored.
   */
  emit(event: SessionEvent): void {
    if (this.#closed) return;
    if (this.#unwatched !== undefined && (this.#bufferActivity || event.kind !== "activity")) {
      if (this.#bufferLimit > 0) {
        this.#unwatched.push(event);
        if (this.#unwatched.length > this.#bufferLimit) this.#unwatched.shift();
      }
    }
    for (const watcher of [...this.#watchers]) {
      try {
        watcher(event);
      } catch {
        // A broken watcher must not break the session or other watchers.
      }
    }
  }

  /**
   * Attach a watcher and return an idempotent unsubscribe function.
   *
   * The first watcher receives any buffered pre-watch events synchronously in order. If the hub
   * is already closed, the watcher is notified with `undefined` (after any buffered replay) and
   * is not retained.
   */
  attach(watcher: LifeEventWatcher): () => void {
    const missed = this.#unwatched;
    if (missed !== undefined) {
      this.#unwatched = undefined;
      for (const event of missed) {
        try {
          watcher(event);
        } catch {
          // Ignore watcher errors during replay so remaining watchers/state stay intact.
        }
      }
    }
    if (this.#closed) {
      try {
        watcher(undefined);
      } catch {
        // Ignore watcher errors on close notification.
      }
      return () => {};
    }
    this.#watchers.add(watcher);
    return () => {
      this.#watchers.delete(watcher);
    };
  }

  /**
   * Return an `AsyncIterable<LifeEvent>` backed by `attach()`.
   *
   * Yields buffered pre-watch events (if this is the first consumer), followed by live events in
   * FIFO order until `close()` is called and queued events are drained.
   */
  stream(): AsyncIterable<SessionEvent> {
    const hub = this;
    return {
      async *[Symbol.asyncIterator](): AsyncGenerator<SessionEvent> {
        const queue: SessionEvent[] = [];
        let finished = false;
        let wake: (() => void) | undefined;
        const unsubscribe = hub.attach((event) => {
          if (event === undefined) finished = true;
          else queue.push(event);
          wake?.();
        });
        try {
          for (;;) {
            const event = queue.shift();
            if (event !== undefined) {
              yield event;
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
          unsubscribe();
        }
      },
    };
  }

  /**
   * Close the hub and notify all attached watchers with `undefined`. Idempotent.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const watchers = [...this.#watchers];
    this.#watchers.clear();
    for (const watcher of watchers) {
      try {
        watcher(undefined);
      } catch {
        // Ignore watcher errors on close.
      }
    }
  }
}
