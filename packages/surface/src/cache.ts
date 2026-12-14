/**
 * Bounded derived GlanceDoc LRU cache (§2.3 step 4-5):
 * - Max 128 variants per subject
 * - Max 16 MiB total bytes across process (LRU eviction)
 * - 60s idle TTL eviction
 * - Mandatory `validUntil <= 30s` for restricted/private data
 * - Immediate purge per subject or globally on policy epoch bump / revocation
 */

import type { GlanceDoc, Stamp } from "./contract.ts";

export interface DerivedCacheConfig {
  readonly maxVariantsPerSubject: number;
  readonly maxTotalBytes: number;
  readonly idleTtlMs: number;
  readonly maxValidUntilMs: number;
}

export const DEFAULT_CACHE_CONFIG: DerivedCacheConfig = {
  maxVariantsPerSubject: 128,
  maxTotalBytes: 16 * 1024 * 1024,
  idleTtlMs: 60_000,
  maxValidUntilMs: 30_000,
};

export interface CachedDocEntry {
  readonly key: string;
  readonly subjectKey: string;
  readonly policy: string;
  readonly doc: GlanceDoc;
  readonly stamp: Stamp;
  readonly sourceRevs: ReadonlyMap<string, string>;
  readonly nextChangeAt?: number;
  readonly bytes: number;
  readonly createdAt: number;
  lastAccessAt: number;
}

const encoder = new TextEncoder();

export class DerivedDocCache {
  private readonly entries = new Map<string, CachedDocEntry>();
  private readonly bySubject = new Map<string, Set<string>>();
  private totalBytes = 0;

  constructor(private readonly config: DerivedCacheConfig = DEFAULT_CACHE_CONFIG) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  variantsFor(subjectKey: string): number {
    return this.bySubject.get(subjectKey)?.size ?? 0;
  }

  /** Remove idle-expired or validity-expired entries. */
  pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      const idleExpired = now - entry.lastAccessAt > this.config.idleTtlMs;
      const validExpired = entry.stamp.validUntil !== undefined && now >= entry.stamp.validUntil;
      const boundaryPassed = entry.nextChangeAt !== undefined && now >= entry.nextChangeAt;
      if (idleExpired || validExpired || boundaryPassed) {
        this.deleteKey(key);
      }
    }
  }

  get(
    key: string,
    now: number,
    currentPolicy: string,
    currentSourceRevs: ReadonlyMap<string, string>,
  ): CachedDocEntry | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;

    if (entry.policy !== currentPolicy) {
      this.deleteKey(key);
      return undefined;
    }
    if (now - entry.lastAccessAt > this.config.idleTtlMs) {
      this.deleteKey(key);
      return undefined;
    }
    if (entry.stamp.validUntil !== undefined && now >= entry.stamp.validUntil) {
      this.deleteKey(key);
      return undefined;
    }
    if (entry.nextChangeAt !== undefined && now >= entry.nextChangeAt) {
      this.deleteKey(key);
      return undefined;
    }
    // Check if any backing source revision changed since this entry was compiled.
    for (const [sourceKey, rev] of entry.sourceRevs) {
      if (currentSourceRevs.get(sourceKey) !== rev) {
        this.deleteKey(key);
        return undefined;
      }
    }

    // Refresh LRU order & access time.
    entry.lastAccessAt = now;
    this.entries.delete(key);
    this.entries.set(key, entry);
    const subjectSet = this.bySubject.get(entry.subjectKey);
    if (subjectSet !== undefined) {
      subjectSet.delete(key);
      subjectSet.add(key);
    }
    return entry;
  }

  set(params: {
    readonly key: string;
    readonly subjectKey: string;
    readonly policy: string;
    readonly doc: GlanceDoc;
    readonly stamp: Stamp;
    readonly sourceRevs: ReadonlyMap<string, string>;
    readonly nextChangeAt?: number;
    readonly now: number;
  }): CachedDocEntry {
    this.pruneExpired(params.now);
    const bytes = encoder.encode(JSON.stringify(params.doc)).byteLength;

    // If single entry alone exceeds total budget, do not retain it.
    const entry: CachedDocEntry = {
      key: params.key,
      subjectKey: params.subjectKey,
      policy: params.policy,
      doc: params.doc,
      stamp: params.stamp,
      sourceRevs: new Map(params.sourceRevs),
      ...(params.nextChangeAt === undefined ? {} : { nextChangeAt: params.nextChangeAt }),
      bytes,
      createdAt: params.now,
      lastAccessAt: params.now,
    };

    if (bytes > this.config.maxTotalBytes) {
      return entry;
    }

    // Replace existing key if present.
    if (this.entries.has(params.key)) {
      this.deleteKey(params.key);
    }

    // Enforce per-subject variant cap (LRU).
    let subjectSet = this.bySubject.get(params.subjectKey);
    if (subjectSet === undefined) {
      subjectSet = new Set();
      this.bySubject.set(params.subjectKey, subjectSet);
    }
    while (subjectSet.size >= this.config.maxVariantsPerSubject) {
      const oldestKey = subjectSet.values().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.deleteKey(oldestKey);
    }

    // Enforce global byte budget (LRU across all subjects).
    while (this.totalBytes + bytes > this.config.maxTotalBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      this.deleteKey(oldestKey);
    }

    // Re-acquire set in case global eviction emptied and deleted it.
    subjectSet = this.bySubject.get(params.subjectKey);
    if (subjectSet === undefined) {
      subjectSet = new Set();
      this.bySubject.set(params.subjectKey, subjectSet);
    }
    this.entries.set(params.key, entry);
    subjectSet.add(params.key);
    this.totalBytes += bytes;
    return entry;
  }

  /** Immediately purge every cached entry belonging to a revoked/updated subject. */
  purgeSubject(subjectKey: string): number {
    const keys = this.bySubject.get(subjectKey);
    if (keys === undefined) return 0;
    const list = [...keys];
    for (const key of list) {
      this.deleteKey(key);
    }
    return list.length;
  }

  /** Immediately purge the entire cache (e.g. emergency switch or global profile change). */
  purgeAll(): number {
    const count = this.entries.size;
    this.entries.clear();
    this.bySubject.clear();
    this.totalBytes = 0;
    return count;
  }

  private deleteKey(key: string): void {
    const existing = this.entries.get(key);
    if (existing === undefined) return;
    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    const subjectSet = this.bySubject.get(existing.subjectKey);
    if (subjectSet !== undefined) {
      subjectSet.delete(key);
      if (subjectSet.size === 0) this.bySubject.delete(existing.subjectKey);
    }
  }
}
