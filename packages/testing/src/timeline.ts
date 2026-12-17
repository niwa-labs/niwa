/**
 * A lightweight deterministic timeline for tests: virtual time, callbacks scheduled at absolute
 * moments, an ordered event log, and a restartable host.
 *
 * `WorldContext` is the surface a scenario drives; `TimelineRunner` (exported from `./index.ts`)
 * builds one over a `TestClock`. Nothing here touches real time or a real socket: callbacks run
 * only when the test advances the clock, and same-moment work keeps its scheduling order.
 */

import type { TestClock } from "./index.ts";

/** One event on a timeline. */
export interface WorldEvent<T = unknown> {
  /** The order the event was emitted in, starting at 1. */
  readonly seq: number;
  /** The virtual moment of the event, in milliseconds since the epoch. */
  readonly at: number;
  /** What happened. */
  readonly type: string;
  /** The data the emitter attached, when it attached any. */
  readonly data?: T;
}

/** What `emit` accepts: a type alone, or a type with data. */
export type WorldEventInput<T = unknown> =
  | string
  | {
      readonly type: string;
      readonly data?: T;
    };

/** A listener called synchronously for every event a world emits. */
export type WorldEventListener = (event: WorldEvent) => void;

/** Host lifecycle hooks a `restartHost` call can use. */
export interface TimelineHost {
  /** Stop the running host. `close` is accepted as an alias of `stop`. */
  stop?(): void | Promise<void>;
  /** Stop the running host, as an alias of `stop`. */
  close?(): void | Promise<void>;
  /** Start a fresh host after the old one stopped. `serve` is accepted as an alias of `start`. */
  start?(): void | Promise<void>;
  /** Start a fresh host, as an alias of `start`. */
  serve?(): void | Promise<void>;
}

/** What a timeline runner is made with. */
export interface TimelineOptions {
  /** The clock that drives the world. A runner made through the index gets a TestClock by default. */
  readonly clock?: TestClock;
  /** The first moment of the default clock, in milliseconds since the epoch. Default: 0. */
  readonly start?: number;
  /** Host lifecycle hooks called by `restartHost` in order: stop/close, then start/serve. */
  readonly host?: TimelineHost;
  /** One callback restoring the host, called by `restartHost` instead of the `host` hooks. */
  readonly restartHost?: () => void | Promise<void>;
}

/** The world a deterministic scenario drives. */
export interface WorldContext {
  /** The virtual clock of the world. */
  readonly clock: TestClock;
  /** The virtual moment now, in milliseconds since the epoch. */
  now(): number;
  /**
   * Run `fn` at the absolute virtual moment `when`.
   *
   * The returned function cancels it. A moment before `now()` is rejected: the past cannot be
   * scheduled. Callbacks due at the same moment run in the order they were scheduled.
   */
  at(when: number, fn: () => void | Promise<void>): () => void;
  /** Move the virtual clock forward by `ms`, running the work that comes due in due order. */
  advance(ms: number): Promise<void>;
  /** Record an event at the current virtual moment. */
  emit<T = unknown>(event: string, data?: T): WorldEvent<T>;
  /** Record an event at the current virtual moment. */
  emit<T = unknown>(event: WorldEventInput<T>): WorldEvent<T>;
  /**
   * Restart the host at the current virtual moment.
   *
   * The host generation advances and a `host.restart` event is recorded first; then the configured
   * restart callback runs, or the host's stop/close hook followed by its start/serve hook.
   */
  restartHost(): Promise<void>;
  /** Every event emitted so far, in emission order. */
  events(): readonly WorldEvent[];
  /** Listen to each event as it is emitted; the returned function stops listening. */
  on(listener: WorldEventListener): () => void;
  /** How many times the host has been restarted. */
  hostGeneration(): number;
}

/** The `WorldContext` implementation a `TimelineRunner` extends. */
export class WorldTimeline implements WorldContext {
  readonly clock: TestClock;
  readonly #host: TimelineHost | undefined;
  readonly #restart: (() => void | Promise<void>) | undefined;
  readonly #events: WorldEvent[] = [];
  readonly #listeners = new Set<WorldEventListener>();
  #seq = 0;
  #generation = 0;

  constructor(clock: TestClock, options: TimelineOptions = {}) {
    this.clock = clock;
    this.#host = options.host;
    this.#restart = options.restartHost;
  }

  now(): number {
    return this.clock.now();
  }

  at(when: number, fn: () => void | Promise<void>): () => void {
    if (typeof fn !== "function") throw new TypeError("at needs a callback function");
    if (!Number.isFinite(when)) {
      throw new TypeError(`at's moment must be a finite number, got ${String(when)}`);
    }
    const now = this.clock.now();
    if (when < now) {
      throw new RangeError(`at cannot schedule work in the past: ${String(when)} is before ${String(now)}`);
    }
    return this.clock.schedule(when, fn);
  }

  async advance(ms: number): Promise<void> {
    await this.clock.advance(ms);
  }

  emit<T = unknown>(event: string | WorldEventInput<T>, data?: T): WorldEvent<T> {
    let type: string;
    let payload: T | undefined;
    if (typeof event === "string") {
      type = event;
      payload = data;
    } else if (event !== null && typeof event === "object") {
      type = event.type;
      payload = event.data;
    } else {
      throw new TypeError("emit needs an event type or an event object with a type");
    }
    if (typeof type !== "string" || type.trim().length === 0) {
      throw new TypeError("an event type must be a non-empty string");
    }
    const stamped: WorldEvent<T> = {
      seq: (this.#seq += 1),
      at: this.clock.now(),
      type,
      ...(payload === undefined ? {} : { data: payload }),
    };
    this.#events.push(stamped);
    // A copy keeps subscription changes during an emit from skipping a listener already due.
    for (const listener of [...this.#listeners]) listener(stamped);
    return stamped;
  }

  on(listener: WorldEventListener): () => void {
    if (typeof listener !== "function") throw new TypeError("on needs a listener function");
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  events(): readonly WorldEvent[] {
    return [...this.#events];
  }

  hostGeneration(): number {
    return this.#generation;
  }

  async restartHost(): Promise<void> {
    this.#generation += 1;
    this.emit("host.restart", { generation: this.#generation });
    if (this.#restart !== undefined) {
      await this.#restart();
      return;
    }
    const host = this.#host;
    if (host === undefined) return;
    const stop = host.stop ?? host.close;
    const start = host.start ?? host.serve;
    if (stop !== undefined) await stop.call(host);
    if (start !== undefined) await start.call(host);
  }
}
