/**
 * Host process pool for live harness session attachments.
 *
 * Separates OS process lifetime from logical session lifetime:
 * - Supports both 1:1 (`"per-session"`) and 1:N (`"shared"`) harness process topologies.
 * - Tracks active turn refcounts (`acquireTurn` / `releaseTurn`) and NEVER evicts a session with
 *   an active turn.
 * - Evicts idle warm processes after `idleTimeoutMs` (default 5 minutes; 0 disables idle timers)
 *   and via LRU when a per-harness `maxWarm` cap is reached (independent of provider quota/concurrency limits).
 * - Evicts idle warm processes pinned to a removed worktree `cwd` without touching active turns.
 * - Idle eviction closes only the OS process (leaving the logical session open and resumable with
 *   its stable grant intact); logical `session.end` releases the pool entry immediately.
 */

import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

import { DEFAULT_PROCESS_MODEL } from "@niwa-labs/harness";
import type { ProcessModel, SessionControl, SessionId } from "@niwa-labs/harness";

import type { SessionRef } from "./identity.ts";

/** Default idle timeout before a warm session process is evicted (5 minutes). */
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;

export interface SessionPoolOptions {
  /** Evict idle warm processes after this many milliseconds of inactivity. Default: 5 minutes. 0 disables idle timers. */
  readonly idleTimeoutMs?: number;
  /** Maximum warm attached processes per harness before LRU eviction of idle sessions runs. */
  readonly maxWarm?: number | Readonly<Record<string, number>>;
  /** Clock returning epoch milliseconds (injectable for deterministic tests). */
  readonly clock?: () => number;
}

export interface SessionPoolDeps {
  /** Serialize eviction against concurrent attach/send/end for the same logical session. */
  readonly withSessionLock: <T>(ref: SessionRef, fn: () => Promise<T>) => Promise<T>;
  /**
   * Whether the logical session still has work that has not settled: a queued, admitted, running,
   * waiting-to-retry, or cancelling operation. A warm process that such work is waiting on is never
   * evicted automatically — the harness of a session that never ran a turn cannot be attached again,
   * and the work it was waiting for would fail with "not found" instead of running.
   */
  readonly hasPendingWork?: (ref: SessionRef) => boolean;
  /**
   * Whether the session holds a goal that is still active. An active goal is work the session is
   * still doing even while no turn runs (a deferred kickoff, a resumed goal, a goal waiting on a
   * questionnaire or verification): its warm process is never idle-evicted.
   */
  readonly hasActiveGoal?: (ref: SessionRef) => boolean;
  /**
   * Whether the logical session has ended. A session that ended while its process was being made is
   * not registered: the harness closed it already, and an entry made for it would close it again.
   */
  readonly isEnded?: (ref: SessionRef) => boolean;
  /** Called right before closing an evicted process so the follower records the exact detach reason. */
  readonly onBeforeEvict?: (ref: SessionRef, reason: string) => void;
  /** Called after an idle process is closed by the pool (when no follower handled the detach). */
  readonly onEvicted?: (ref: SessionRef, reason: string) => void;
}

export interface PoolRegisterInput {
  readonly ref: SessionRef;
  readonly id: SessionId;
  readonly harness: string;
  readonly processModel?: ProcessModel;
  readonly cwd?: string;
  readonly control: SessionControl;
}

export interface PoolEntrySnapshot {
  readonly ref: SessionRef;
  readonly harness: string;
  readonly processModel: ProcessModel;
  readonly cwd?: string;
  readonly activeTurns: number;
  readonly lastUsedAt: number;
}

/** Read-only inspection view exposed on `SessionsPlugin`. */
export interface SessionProcessPoolView {
  has(ref: SessionRef): boolean;
  warmCount(harness?: string): number;
  activeTurnsOf(ref: SessionRef): number;
  isIdle(ref: SessionRef): boolean;
  snapshot(): readonly PoolEntrySnapshot[];
  evict(ref: SessionRef, reason?: string): Promise<boolean>;
  evictIdleForCwd(cwd: string, reason?: string): Promise<SessionRef[]>;
}

interface PoolEntry {
  readonly ref: SessionRef;
  readonly id: SessionId;
  readonly harness: string;
  readonly processModel: ProcessModel;
  cwd?: string;
  control: SessionControl;
  activeTurns: number;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function normalizePath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function cwdMatchesDir(entryCwd: string, removedDir: string): boolean {
  const normEntry = normalizePath(entryCwd);
  const normRemoved = normalizePath(removedDir);
  if (normEntry === normRemoved) return true;
  const prefix = normRemoved.endsWith(sep) ? normRemoved : `${normRemoved}${sep}`;
  return normEntry.startsWith(prefix);
}

/**
 * Host-owned process pool managing warm harness attachments across 1:1 and 1:N topologies.
 */
export class SessionProcessPool implements SessionProcessPoolView {
  readonly #idleTimeoutMs: number;
  readonly #maxWarm: number | Readonly<Record<string, number>> | undefined;
  readonly #clock: () => number;
  readonly #deps: SessionPoolDeps;
  readonly #entries = new Map<SessionRef, PoolEntry>();
  /** Pending turn leases acquired before `register()` completes for a session. */
  readonly #pendingTurns = new Map<SessionRef, number>();
  /** Harness-level idle timers for `"shared"` (1:N) harnesses. */
  readonly #sharedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #disposed = false;

  constructor(options: SessionPoolOptions = {}, deps: SessionPoolDeps) {
    const timeout = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(timeout) || timeout < 0) {
      throw new TypeError(`pool idleTimeoutMs must be a non-negative finite number, got ${String(timeout)}`);
    }
    if (typeof options.maxWarm === "number") {
      if (!Number.isInteger(options.maxWarm) || options.maxWarm < 1) {
        throw new TypeError(`pool maxWarm must be a positive integer, got ${String(options.maxWarm)}`);
      }
    } else if (options.maxWarm !== undefined) {
      for (const [harness, limit] of Object.entries(options.maxWarm)) {
        if (!Number.isInteger(limit) || limit < 1) {
          throw new TypeError(`pool maxWarm for "${harness}" must be a positive integer, got ${String(limit)}`);
        }
      }
    }
    this.#idleTimeoutMs = timeout;
    this.#maxWarm = options.maxWarm;
    this.#clock = options.clock ?? (() => Date.now());
    this.#deps = deps;
  }

  /** Re-enable the pool when the plugin service restarts after dispose(). */
  reopen(): void {
    this.#disposed = false;
  }

  has(ref: SessionRef): boolean {
    return this.#entries.has(ref);
  }

  warmCount(harness?: string): number {
    if (harness === undefined) return this.#entries.size;
    let count = 0;
    for (const entry of this.#entries.values()) {
      if (entry.harness === harness) count += 1;
    }
    return count;
  }

  activeTurnsOf(ref: SessionRef): number {
    return this.#entries.get(ref)?.activeTurns ?? this.#pendingTurns.get(ref) ?? 0;
  }

  isIdle(ref: SessionRef): boolean {
    const entry = this.#entries.get(ref);
    return entry !== undefined && entry.activeTurns === 0;
  }

  snapshot(): readonly PoolEntrySnapshot[] {
    return [...this.#entries.values()].map((entry) => ({
      ref: entry.ref,
      harness: entry.harness,
      processModel: entry.processModel,
      ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
      activeTurns: entry.activeTurns,
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  /** Register or refresh a warm attached session in the pool. */
  register(input: PoolRegisterInput): void {
    if (this.#disposed) return;
    // A session that ended while its process was being made is nobody's to hold warm: the harness
    // has closed it, and an entry made here would only close it a second time when it went idle.
    if (this.#deps.isEnded?.(input.ref) === true) return;
    const now = this.#clock();
    const existing = this.#entries.get(input.ref);
    if (existing !== undefined) {
      existing.control = input.control;
      if (input.cwd !== undefined) existing.cwd = input.cwd;
      existing.lastUsedAt = now;
      if (existing.activeTurns === 0) this.#armTimer(existing);
      return;
    }
    const pending = this.#pendingTurns.get(input.ref) ?? 0;
    this.#pendingTurns.delete(input.ref);
    const entry: PoolEntry = {
      ref: input.ref,
      id: input.id,
      harness: input.harness,
      processModel: input.processModel ?? DEFAULT_PROCESS_MODEL,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      control: input.control,
      activeTurns: pending,
      lastUsedAt: now,
    };
    this.#entries.set(input.ref, entry);
    if (entry.activeTurns > 0) {
      this.#clearTimer(entry);
    } else {
      this.#armTimer(entry);
    }
  }

  /**
   * Mark a turn (or in-flight dispatch) active for `ref`.
   * Guarantees the pool will NOT evict `ref` (or its shared harness daemon) until every acquired
   * lease is released. Returns an idempotent release function bound to this attachment epoch so
   * stale releases from an evicted/replaced process never decrement a newer attachment's refcount.
   */
  acquireTurn(ref: SessionRef): () => void {
    const entry = this.#entries.get(ref);
    if (entry !== undefined) {
      entry.activeTurns += 1;
      entry.lastUsedAt = this.#clock();
      this.#clearTimer(entry);
    } else {
      this.#pendingTurns.set(ref, (this.#pendingTurns.get(ref) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.#entries.get(ref);
      if (entry !== undefined) {
        if (current === entry) this.releaseTurn(ref);
        return;
      }
      this.releaseTurn(ref);
    };
  }

  /** Release one active turn lease for `ref`; re-arms idle eviction when refcount reaches 0. */
  releaseTurn(ref: SessionRef): void {
    const entry = this.#entries.get(ref);
    if (entry !== undefined) {
      entry.activeTurns = Math.max(0, entry.activeTurns - 1);
      entry.lastUsedAt = this.#clock();
      if (entry.activeTurns === 0) {
        this.#armTimer(entry);
      }
      return;
    }
    const pending = this.#pendingTurns.get(ref);
    if (pending !== undefined) {
      if (pending <= 1) this.#pendingTurns.delete(ref);
      else this.#pendingTurns.set(ref, pending - 1);
    }
  }

  /** Record recent activity on a warm session and reset its idle timer if currently idle. */
  touch(ref: SessionRef): void {
    const entry = this.#entries.get(ref);
    if (entry === undefined) return;
    entry.lastUsedAt = this.#clock();
    if (entry.activeTurns === 0) this.#armTimer(entry);
  }

  /**
   * Ensure room for one new warm process on `harness` when `maxWarm` is configured.
   * Evicts least-recently-used idle sessions first; NEVER evicts sessions with active turns.
   * Warm process eviction is completely decoupled from provider API concurrency/quota caps.
   */
  async makeRoom(harness: string, excludeRef?: SessionRef): Promise<number> {
    if (this.#disposed) return 0;
    const limit = this.#limitFor(harness);
    if (limit === undefined) return 0;

    // If `excludeRef` is already warm, we don't need an additional slot.
    if (excludeRef !== undefined && this.#entries.has(excludeRef)) return 0;

    const candidates = [...this.#entries.values()]
      .filter((entry) => entry.harness === harness && entry.ref !== excludeRef)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

    let excess = candidates.length - (limit - 1);
    if (excess <= 0) return 0;

    let evicted = 0;
    for (const candidate of candidates) {
      if (excess <= 0) break;
      if (candidate.activeTurns > 0) continue;
      // A process that queued work is waiting on is not idle, whatever its turn refcount says.
      if (this.#hasPendingWork(candidate.ref)) continue;
      if (candidate.control.close === undefined) continue;
      const ok = await this.evict(candidate.ref, "pool maxWarm LRU eviction");
      if (ok) {
        evicted += 1;
        excess -= 1;
      }
    }
    return evicted;
  }

  /**
   * Evict a single idle warm process (`activeTurns === 0`), keeping its logical session and grant open.
   * Returns `false` if the session is not in the pool, has an active turn or pending work, or cannot
   * be closed. An explicit eviction (`session.sleep`) asks for `ignorePendingWork`: it closes the
   * process whether or not the session still has work queued.
   */
  async evict(
    ref: SessionRef,
    reason = "idle timeout",
    options?: {
      readonly ignorePendingWork?: boolean;
      /** Asked again under the session lock: whether something else now forbids the eviction. */
      readonly blockIf?: () => boolean;
    },
  ): Promise<boolean> {
    if (this.#disposed) return false;
    const blocking = (): boolean =>
      options?.blockIf?.() === true || (options?.ignorePendingWork !== true && this.#hasPendingWork(ref));
    const peek = this.#entries.get(ref);
    if (peek === undefined || peek.activeTurns > 0 || peek.control.close === undefined) return false;
    if (blocking()) return false;

    return await this.#deps.withSessionLock(ref, async () => {
      const entry = this.#entries.get(ref);
      if (entry === undefined || entry.activeTurns > 0 || entry.control.close === undefined) return false;
      if (blocking()) return false;
      this.#removeEntry(entry);
      this.#deps.onBeforeEvict?.(ref, reason);
      // A session that ended already had its process closed: an entry that outlived the end is
      // dropped without closing the harness a second time.
      if (this.#deps.isEnded?.(ref) === true) {
        this.#deps.onEvicted?.(ref, reason);
        return true;
      }
      try {
        await entry.control.close(entry.id);
      } catch {
        // Best-effort process stop; logical session remains resumable on disk.
      }
      this.#deps.onEvicted?.(ref, reason);
      return true;
    });
  }

  /**
   * Evict all idle warm processes whose working directory is `cwd` (or inside `cwd`).
   * Active turns are never interrupted or evicted. A session whose worktree is gone keeps no process
   * there: queued work is left to start a fresh process where the session is resumed, not to run in
   * a directory that no longer exists.
   */
  async evictIdleForCwd(cwd: string, reason = "worktree removed"): Promise<SessionRef[]> {
    if (this.#disposed || cwd.length === 0) return [];
    const matching = [...this.#entries.values()].filter(
      (entry) => entry.cwd !== undefined && entry.activeTurns === 0 && cwdMatchesDir(entry.cwd, cwd),
    );
    const evicted: SessionRef[] = [];
    for (const entry of matching) {
      if (await this.evict(entry.ref, reason, { ignorePendingWork: true })) {
        evicted.push(entry.ref);
      }
    }
    return evicted;
  }

  /**
   * Immediately drop `ref` from the pool without invoking `control.close` (used by logical `session.end`,
   * `session.handoff`, and natural follower stream completion).
   */
  releaseSession(ref: SessionRef): void {
    this.#pendingTurns.delete(ref);
    const entry = this.#entries.get(ref);
    if (entry === undefined) return;
    this.#removeEntry(entry);
  }

  /** Stop all idle timers and release pool bookkeeping on host shutdown. */
  dispose(): void {
    this.#disposed = true;
    for (const entry of this.#entries.values()) {
      if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    }
    for (const timer of this.#sharedTimers.values()) clearTimeout(timer);
    this.#entries.clear();
    this.#pendingTurns.clear();
    this.#sharedTimers.clear();
  }

  /** Whether queued or in-flight work is waiting on the process of `ref`. */
  #hasPendingWork(ref: SessionRef): boolean {
    try {
      return this.#deps.hasPendingWork?.(ref) === true || this.#deps.hasActiveGoal?.(ref) === true;
    } catch {
      // A pool that cannot tell keeps the process: losing one to a failed lookup is the worse failure.
      return true;
    }
  }

  #limitFor(harness: string): number | undefined {
    if (typeof this.#maxWarm === "number") return this.#maxWarm;
    if (this.#maxWarm !== undefined && this.#maxWarm[harness] !== undefined) return this.#maxWarm[harness];
    return undefined;
  }

  #removeEntry(entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    this.#entries.delete(entry.ref);
    if (entry.processModel === "shared") {
      this.#reconcileSharedTimer(entry.harness);
    }
  }

  #clearTimer(entry: PoolEntry): void {
    if (entry.processModel === "shared") {
      const timer = this.#sharedTimers.get(entry.harness);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.#sharedTimers.delete(entry.harness);
      }
      return;
    }
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  #armTimer(entry: PoolEntry): void {
    if (this.#disposed || this.#idleTimeoutMs <= 0) return;
    // The idle countdown of a session with work still queued does not run: it starts again when that
    // work settles and the session is touched.
    if (this.#hasPendingWork(entry.ref)) {
      this.#clearTimer(entry);
      return;
    }
    if (entry.processModel === "shared") {
      this.#reconcileSharedTimer(entry.harness);
      return;
    }
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    const elapsed = Math.max(0, this.#clock() - entry.lastUsedAt);
    const delay = Math.max(1, this.#idleTimeoutMs - elapsed);
    const timer = setTimeout(() => {
      entry.idleTimer = undefined;
      void this.#onPerSessionTimeout(entry.ref);
    }, delay);
    timer.unref?.();
    entry.idleTimer = timer;
  }

  async #onPerSessionTimeout(ref: SessionRef): Promise<void> {
    if (this.#disposed) return;
    const entry = this.#entries.get(ref);
    if (entry === undefined || entry.activeTurns > 0) return;
    // Whatever was queued for the session between the arm and the fire holds it warm, and counts as
    // activity: the countdown starts over when that work is done.
    if (this.#hasPendingWork(ref)) {
      entry.lastUsedAt = this.#clock();
      this.#armTimer(entry);
      return;
    }
    const elapsed = this.#clock() - entry.lastUsedAt;
    if (elapsed < this.#idleTimeoutMs) {
      this.#armTimer(entry);
      return;
    }
    await this.evict(ref, "idle timeout");
  }

  #reconcileSharedTimer(harness: string): void {
    const existing = this.#sharedTimers.get(harness);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#sharedTimers.delete(harness);
    }
    if (this.#disposed || this.#idleTimeoutMs <= 0) return;
    const peers = [...this.#entries.values()].filter((e) => e.harness === harness && e.processModel === "shared");
    if (peers.length === 0) return;
    // Shared daemon stays alive as long as ANY session on this harness has an active turn, or work
    // still queued: the daemon of a session that never ran a turn cannot be attached again.
    if (peers.some((e) => e.activeTurns > 0)) return;
    if (peers.some((e) => this.#hasPendingWork(e.ref))) return;
    const latestActivity = Math.max(...peers.map((e) => e.lastUsedAt));
    const elapsed = Math.max(0, this.#clock() - latestActivity);
    const delay = Math.max(1, this.#idleTimeoutMs - elapsed);
    const timer = setTimeout(() => {
      this.#sharedTimers.delete(harness);
      void this.#onSharedTimeout(harness);
    }, delay);
    timer.unref?.();
    this.#sharedTimers.set(harness, timer);
  }

  async #onSharedTimeout(harness: string): Promise<void> {
    const sharedPeers = (): PoolEntry[] =>
      [...this.#entries.values()].filter((e) => e.harness === harness && e.processModel === "shared");
    const peers = sharedPeers();
    if (peers.length === 0) return;
    for (const peer of peers) {
      if (this.#disposed) return;
      const current = sharedPeers();
      if (current.length === 0) return;
      if (current.some((e) => e.activeTurns > 0)) return;
      if (current.some((e) => this.#hasPendingWork(e.ref))) {
        // Queued work holds the daemon warm; its countdown restarts once that work settles.
        for (const peer of current) peer.lastUsedAt = this.#clock();
        this.#reconcileSharedTimer(harness);
        return;
      }
      const latestActivity = Math.max(...current.map((e) => e.lastUsedAt));
      if (this.#clock() - latestActivity < this.#idleTimeoutMs) {
        this.#reconcileSharedTimer(harness);
        return;
      }
      // The daemon is one process for every session of the harness: it goes only when every sibling
      // is still idle and holds nothing queued, asked again under the lock this eviction takes.
      const siblingBusy = (): boolean =>
        [...this.#entries.values()].some(
          (e) => e.harness === harness && e.processModel === "shared" && (e.activeTurns > 0 || this.#hasPendingWork(e.ref)),
        );
      await this.evict(peer.ref, "shared harness idle timeout", { blockIf: siblingBusy });
    }
  }
}
