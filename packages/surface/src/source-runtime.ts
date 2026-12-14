/**
 * Domain `Source<K, Row>` runtime (§2.3):
 * - Subscribe-before-snapshot boundary (journal seq + in-memory generation)
 * - Keyed invalidation (`Change<K>`) via `lookup(keys, at)`
 * - 50ms coalescing window, single in-flight recompute per partition + single rerun flag
 * - >256 dirty keys collapse to a single partition `reset` (`snapshot`)
 * - Missing row in successful `lookup` deletes the row from the partition map
 * - In-memory `listen()` triggers (e.g. pool cooldowns) with zero journal writes
 * - Cold-miss single-flight deduplication (parallel callers never spawn duplicate loads)
 * - Stale-on-error retention preserving last good snapshot + `observedAt` + error message
 */

import type { JournalReader, StoredRecord } from "@niwa-labs/core";

import type {
  Batch,
  Change,
  Commit,
  Dispose,
  Partition,
  ReadSnapshot,
  Source,
  SourceId,
} from "./contract.ts";

export const DEFAULT_COALESCE_MS = 50;
export const MAX_DIRTY_KEYS_BEFORE_RESET = 256;
const MAX_SNAPSHOT_RETRIES = 3;

export type PartitionStatus = "cold" | "loading" | "fresh" | "stale" | "unavailable";

export interface PartitionView<Row = unknown> {
  readonly status: PartitionStatus;
  readonly rows: ReadonlyMap<string, Row>;
  readonly rev: string;
  readonly observedAt?: number;
  readonly error?: string;
}

interface PendingDelta<K> {
  readonly seq: number;
  readonly generation: number;
  readonly change: Change<K>;
}

interface PartitionState<K, Row> {
  readonly partition: Partition;
  status: PartitionStatus;
  readonly rows: Map<string, Row>;
  rev: string;
  revCounter: number;
  observedAt?: number;
  error?: string;
  /** Snapshot boundary seq / generation of the currently materialized state. */
  appliedSeq: number;
  appliedGen: number;
  /** Coalescing queue for the next refresh cycle. */
  readonly dirtyKeys: Map<string, K>;
  dirtyReset: boolean;
  /** Buffered changes arriving during an active snapshot boundary. */
  snapshotBuffer: PendingDelta<K>[] | null;
  /** Single in-flight recompute promise and single rerun flag. */
  inFlight: Promise<void> | null;
  rerunPending: boolean;
  coalesceCancel: Dispose | null;
}

export interface SourceRuntimeClock {
  now(): number;
  schedule(at: number, fn: () => void): Dispose;
}

export interface SourceRuntimeOptions {
  readonly clock: SourceRuntimeClock;
  readonly journal: () => JournalReader | undefined;
  readonly coalesceMs?: number;
  readonly maxDirtyKeys?: number;
  readonly onMutated?: (sourceId: SourceId, partition: Partition, rev: string) => void;
}

/** Deterministic string serializer for string, number, tuple, or object keys. */
export function canonicalKeyId(key: unknown): string {
  if (typeof key === "string") return key;
  if (typeof key === "number" || typeof key === "boolean") return String(key);
  if (Array.isArray(key)) return JSON.stringify(key);
  if (key !== null && typeof key === "object") {
    const entries = Object.entries(key as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return JSON.stringify(entries);
  }
  return String(key);
}

function isPromiseLike<T>(val: T | Promise<T>): val is Promise<T> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    typeof (val as { then?: unknown }).then === "function"
  );
}

class ManagedSource<K, Row, SafeRow> {
  private readonly partitions = new Map<Partition, PartitionState<K, Row>>();
  private listenDispose: Dispose | null = null;
  private disposed = false;
  private latestGeneration = 0;

  constructor(
    readonly source: Source<K, Row, SafeRow>,
    private readonly opts: SourceRuntimeOptions,
    private readonly coalesceMs: number,
    private readonly maxDirtyKeys: number,
  ) {}

  keyIdOf(key: K): string {
    return this.source.keyId ? this.source.keyId(key) : canonicalKeyId(key);
  }

  /** Subscribe to in-memory `source.listen()` BEFORE any initial snapshot is taken. */
  start(): void {
    if (this.listenDispose !== null || this.disposed) return;
    if (typeof this.source.listen === "function") {
      this.listenDispose = this.source.listen((event, generation) => {
        if (this.disposed) return;
        if (generation > this.latestGeneration) this.latestGeneration = generation;
        this.enqueueChange(event, this.currentSeq(), generation);
      });
    }
  }

  stop(): void {
    this.disposed = true;
    this.listenDispose?.();
    this.listenDispose = null;
    for (const state of this.partitions.values()) {
      state.coalesceCancel?.();
      state.coalesceCancel = null;
    }
  }

  /** Pre-warm configured cheap partitions (defaults to `["default"]`). */
  async warm(): Promise<void> {
    const list = this.source.warmPartitions ?? ["default"];
    await Promise.all(list.map((part) => this.loadPartitionNow(part)));
  }

  /** Handle a committed batch of journal records (subscribe-before-snapshot safe). */
  onCommit(commit: Commit): void {
    if (this.disposed) return;
    let changes: readonly Change<K>[];
    try {
      changes = this.source.affected(commit);
    } catch {
      // Unrecognized / failing affected() falls back to resetting active partitions.
      changes = [{ kind: "reset" }];
    }
    if (!changes || changes.length === 0) return;
    const gen = this.currentGeneration();
    for (const change of changes) {
      this.enqueueChange(change, commit.seq, gen);
    }
  }

  /**
   * Read the current materialized view of a partition.
   * On a cold partition:
   * - If `snapshot()` returns synchronously, populates immediately and returns `"fresh"`.
   * - If `snapshot()` returns an async Promise, deduplicates into ONE in-flight task
   *   and returns `"unavailable"` until ready (never spawning duplicate parallel loads).
   */
  readPartition(partition: Partition): PartitionView<Row> {
    let state = this.partitions.get(partition);
    if (state === undefined) {
      state = this.createPartition(partition);
      this.partitions.set(partition, state);
      this.triggerColdLoad(state);
    }
    return {
      status: state.status === "loading" ? "unavailable" : state.status,
      rows: state.rows,
      rev: state.rev,
      ...(state.observedAt === undefined ? {} : { observedAt: state.observedAt }),
      ...(state.error === undefined ? {} : { error: state.error }),
    };
  }

  /** Wait for all active coalescing timers and in-flight refreshes on this source to finish. */
  async flush(): Promise<void> {
    for (const state of this.partitions.values()) {
      if (state.coalesceCancel !== null) {
        state.coalesceCancel();
        state.coalesceCancel = null;
        this.kickRefresh(state);
      }
      while (state.inFlight !== null) {
        await state.inFlight;
      }
    }
  }

  /** Current revision string for a partition (or `"cold"`). */
  partitionRev(partition: Partition): string {
    return this.partitions.get(partition)?.rev ?? "cold";
  }

  private currentSeq(): number {
    return Number(this.opts.journal()?.last() ?? 0);
  }

  private currentGeneration(): number {
    const reported = this.source.generation?.();
    if (typeof reported === "number" && reported > this.latestGeneration) {
      this.latestGeneration = reported;
    }
    return this.latestGeneration;
  }

  private makeSnapshot(): ReadSnapshot {
    const journal = this.opts.journal();
    return {
      seq: Number(journal?.last() ?? 0),
      at: this.opts.clock.now(),
      ...(journal === undefined ? {} : { journal }),
    };
  }

  private createPartition(partition: Partition): PartitionState<K, Row> {
    return {
      partition,
      status: "cold",
      rows: new Map(),
      rev: "0",
      revCounter: 0,
      appliedSeq: 0,
      appliedGen: 0,
      dirtyKeys: new Map(),
      dirtyReset: false,
      snapshotBuffer: null,
      inFlight: null,
      rerunPending: false,
      coalesceCancel: null,
    };
  }

  private bumpRev(state: PartitionState<K, Row>, batchRev?: string): void {
    state.revCounter += 1;
    state.rev = batchRev ? `${batchRev}#${String(state.revCounter)}` : String(state.revCounter);
    this.opts.onMutated?.(this.source.id, state.partition, state.rev);
  }

  private enqueueChange(change: Change<K>, seq: number, generation: number): void {
    if (change.kind === "reset") {
      const targetPart = change.partition;
      const targets =
        targetPart !== undefined
          ? ([this.partitions.get(targetPart)].filter(Boolean) as PartitionState<K, Row>[])
          : [...this.partitions.values()];
      for (const state of targets) {
        if (state.snapshotBuffer !== null) {
          state.snapshotBuffer.push({ seq, generation, change });
        } else {
          this.markDirty(state, change);
        }
      }
      return;
    }

    if (change.keys.length === 0) return;
    for (const state of this.partitions.values()) {
      if (state.snapshotBuffer !== null) {
        state.snapshotBuffer.push({ seq, generation, change });
      } else {
        this.markDirty(state, change);
      }
    }
  }

  private markDirty(state: PartitionState<K, Row>, change: Change<K>): void {
    if (change.kind === "reset") {
      state.dirtyReset = true;
      state.dirtyKeys.clear();
    } else if (!state.dirtyReset) {
      for (const key of change.keys) {
        state.dirtyKeys.set(this.keyIdOf(key), key);
        if (state.dirtyKeys.size > this.maxDirtyKeys) {
          state.dirtyReset = true;
          state.dirtyKeys.clear();
          break;
        }
      }
    }
    this.scheduleCoalesced(state);
  }

  private scheduleCoalesced(state: PartitionState<K, Row>): void {
    if (this.disposed) return;
    if (state.inFlight !== null) {
      // Single pending rerun flag while one recompute is active on this partition.
      state.rerunPending = true;
      return;
    }
    if (state.coalesceCancel !== null) {
      // Already within the 50ms coalescing window.
      return;
    }
    if (this.coalesceMs <= 0) {
      this.kickRefresh(state);
      return;
    }
    state.coalesceCancel = this.opts.clock.schedule(
      this.opts.clock.now() + this.coalesceMs,
      () => {
        state.coalesceCancel = null;
        if (!this.disposed) {
          this.kickRefresh(state);
        }
      },
    );
  }

  private triggerColdLoad(state: PartitionState<K, Row>): void {
    if (state.inFlight !== null) return;
    const seqBefore = this.currentSeq();
    const genBefore = this.currentGeneration();
    const snap = this.makeSnapshot();
    state.snapshotBuffer = [];

    try {
      const maybeBatch = this.source.snapshot(state.partition, snap);
      if (!isPromiseLike(maybeBatch)) {
        // Synchronous snapshot: immediately ready without cold-miss unavailability!
        const genAfter = this.currentGeneration();
        const buffered = state.snapshotBuffer;
        state.snapshotBuffer = null;
        this.applySnapshotBatch(state, maybeBatch, seqBefore, genAfter);
        this.replayBuffered(state, buffered, seqBefore, genBefore);
        return;
      }

      // Async snapshot: mark loading (single-flight deduplicated) and settle asynchronously.
      state.status = "loading";
      const task = this.finishAsyncSnapshot(state, maybeBatch, seqBefore, genBefore);
      state.inFlight = task;
    } catch (err) {
      state.snapshotBuffer = null;
      state.status = "unavailable";
      state.error = err instanceof Error ? err.message : String(err);
      this.bumpRev(state);
    }
  }

  private async loadPartitionNow(partition: Partition): Promise<void> {
    let state = this.partitions.get(partition);
    if (state === undefined) {
      state = this.createPartition(partition);
      this.partitions.set(partition, state);
      this.triggerColdLoad(state);
    }
    if (state.inFlight !== null) {
      await state.inFlight;
    }
  }

  private async finishAsyncSnapshot(
    state: PartitionState<K, Row>,
    initialPromise: Promise<Batch<Row>>,
    seqBefore: number,
    genBefore: number,
  ): Promise<void> {
    try {
      let attempt = 0;
      let batchPromise = initialPromise;
      let capturedSeq = seqBefore;
      let capturedGen = genBefore;

      for (;;) {
        const batch = await batchPromise;
        const buffered = state.snapshotBuffer ?? [];
        const genAfter = this.currentGeneration();
        // If in-memory generation advanced without buffered events, retry snapshot cleanly.
        if (
          this.source.generation !== undefined &&
          genAfter !== capturedGen &&
          buffered.length === 0 &&
          attempt < MAX_SNAPSHOT_RETRIES
        ) {
          attempt += 1;
          capturedSeq = this.currentSeq();
          capturedGen = genAfter;
          state.snapshotBuffer = [];
          batchPromise = Promise.resolve(this.source.snapshot(state.partition, this.makeSnapshot()));
          continue;
        }
        state.snapshotBuffer = null;
        this.applySnapshotBatch(state, batch, capturedSeq, genAfter);
        this.replayBuffered(state, buffered, capturedSeq, capturedGen);
        break;
      }
    } catch (err) {
      state.snapshotBuffer = null;
      const message = err instanceof Error ? err.message : String(err);
      if (state.observedAt !== undefined) {
        state.status = "stale";
        state.error = message;
      } else {
        state.status = "unavailable";
        state.error = message;
      }
      this.bumpRev(state);
    } finally {
      state.inFlight = null;
      if (state.rerunPending && !this.disposed) {
        state.rerunPending = false;
        this.kickRefresh(state);
      }
    }
  }

  private applySnapshotBatch(
    state: PartitionState<K, Row>,
    batch: Batch<Row>,
    seq: number,
    gen: number,
  ): void {
    // Never let an older read overwrite newer materialized state.
    if (seq < state.appliedSeq || gen < state.appliedGen) return;
    state.rows.clear();
    for (const row of batch.rows) {
      const k = this.source.key(row);
      state.rows.set(this.keyIdOf(k), row);
    }
    state.appliedSeq = seq;
    state.appliedGen = gen;
    state.observedAt = batch.observedAt;
    state.status = "fresh";
    state.error = undefined;
    this.bumpRev(state, batch.rev);
  }

  private replayBuffered(
    state: PartitionState<K, Row>,
    buffered: readonly PendingDelta<K>[],
    seqBefore: number,
    genBefore: number,
  ): void {
    let any = false;
    for (const delta of buffered) {
      if (delta.seq > seqBefore || delta.generation > genBefore) {
        if (delta.change.kind === "reset") {
          state.dirtyReset = true;
          state.dirtyKeys.clear();
        } else if (!state.dirtyReset) {
          for (const key of delta.change.keys) {
            state.dirtyKeys.set(this.keyIdOf(key), key);
            if (state.dirtyKeys.size > this.maxDirtyKeys) {
              state.dirtyReset = true;
              state.dirtyKeys.clear();
              break;
            }
          }
        }
        any = true;
      }
    }
    if (any) {
      state.rerunPending = true;
      if (state.inFlight === null) {
        state.rerunPending = false;
        this.scheduleCoalesced(state);
      }
    }
  }

  private kickRefresh(state: PartitionState<K, Row>): void {
    if (this.disposed || state.inFlight !== null) {
      state.rerunPending = true;
      return;
    }
    const doReset = state.dirtyReset;
    const keys = doReset ? [] : [...state.dirtyKeys.entries()];
    state.dirtyReset = false;
    state.dirtyKeys.clear();
    if (!doReset && keys.length === 0) return;

    const run = async (): Promise<void> => {
      try {
        if (doReset) {
          const seqBefore = this.currentSeq();
          const genBefore = this.currentGeneration();
          state.snapshotBuffer = [];
          const batch = await this.source.snapshot(state.partition, this.makeSnapshot());
          const buffered = state.snapshotBuffer ?? [];
          state.snapshotBuffer = null;
          this.applySnapshotBatch(state, batch, seqBefore, this.currentGeneration());
          this.replayBuffered(state, buffered, seqBefore, genBefore);
        } else {
          const snap = this.makeSnapshot();
          const genBefore = this.currentGeneration();
          const rawKeys = keys.map(([, k]) => k);
          const batch = await this.source.lookup(rawKeys, snap);
          const returnedIds = new Set<string>();
          for (const row of batch.rows) {
            const k = this.source.key(row);
            const id = this.keyIdOf(k);
            returnedIds.add(id);
            state.rows.set(id, row);
          }
          // Any queried key absent from a successful lookup is deleted from the partition!
          for (const [id] of keys) {
            if (!returnedIds.has(id)) {
              state.rows.delete(id);
            }
          }
          state.appliedSeq = Math.max(state.appliedSeq, snap.seq);
          state.appliedGen = Math.max(state.appliedGen, genBefore, this.currentGeneration());
          state.observedAt = batch.observedAt;
          state.status = "fresh";
          state.error = undefined;
          this.bumpRev(state, batch.rev);
        }
      } catch (err) {
        state.snapshotBuffer = null;
        const message = err instanceof Error ? err.message : String(err);
        if (state.observedAt !== undefined) {
          // Retain last known good copy marked stale with error.
          state.status = "stale";
          state.error = message;
        } else {
          state.status = "unavailable";
          state.error = message;
        }
        this.bumpRev(state);
      } finally {
        state.inFlight = null;
        if ((state.rerunPending || state.dirtyReset || state.dirtyKeys.size > 0) && !this.disposed) {
          state.rerunPending = false;
          this.scheduleCoalesced(state);
        }
      }
    };

    state.inFlight = run();
  }
}

/** Coordinates all registered `Source<K, Row>` runtimes for one host. */
export class SourceManager {
  private readonly managed = new Map<SourceId, ManagedSource<any, any, any>>();

  constructor(
    sources: ReadonlyMap<SourceId, { readonly plugin: string; readonly source: Source<any, any, any> }>,
    private readonly opts: SourceRuntimeOptions,
  ) {
    const coalesceMs = opts.coalesceMs ?? DEFAULT_COALESCE_MS;
    const maxDirtyKeys = opts.maxDirtyKeys ?? MAX_DIRTY_KEYS_BEFORE_RESET;
    for (const [id, entry] of sources) {
      this.managed.set(id, new ManagedSource(entry.source, opts, coalesceMs, maxDirtyKeys));
    }
  }

  /** Subscribe all sources BEFORE taking initial snapshots. */
  start(): void {
    for (const entry of this.managed.values()) {
      entry.start();
    }
  }

  /** Pre-warm cheap initial partitions across all sources. */
  async warm(): Promise<void> {
    await Promise.all([...this.managed.values()].map((m) => m.warm()));
  }

  stop(): void {
    for (const entry of this.managed.values()) {
      entry.stop();
    }
  }

  onCommit(records: readonly StoredRecord[]): void {
    if (records.length === 0) return;
    const maxSeq = Number(records.at(-1)?.seq ?? 0);
    const commit: Commit = { records, seq: maxSeq };
    for (const entry of this.managed.values()) {
      entry.onCommit(commit);
    }
  }

  read(sourceId: SourceId, partition: Partition): PartitionView<unknown> | undefined {
    return this.managed.get(sourceId)?.readPartition(partition);
  }

  partitionRev(sourceId: SourceId, partition: Partition): string {
    return this.managed.get(sourceId)?.partitionRev(partition) ?? "missing";
  }

  async flush(): Promise<void> {
    await Promise.all([...this.managed.values()].map((m) => m.flush()));
  }
}
