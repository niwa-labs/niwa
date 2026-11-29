/**
 * Tracks detached async continuations and drains them in waves until quiescence.
 *
 * Ensures background `observe` chains cannot outlive scope teardown or plugin unload.
 */

export class DetachedRuns {
  private readonly inflight = new Set<Promise<unknown>>();

  /** Number of currently unsettled async runs. */
  get pending(): number {
    return this.inflight.size;
  }

  /** Track a promise until it settles, returning the original promise unchanged. */
  track<T>(run: Promise<T>): Promise<T> {
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.inflight.add(settled);
    void settled.finally(() => {
      this.inflight.delete(settled);
    });
    return run;
  }

  /** Wait until all in-flight runs and any waves they spawn have settled. */
  async drain(): Promise<void> {
    while (this.inflight.size > 0) {
      const wave = [...this.inflight];
      await Promise.allSettled(wave);
    }
  }
}
