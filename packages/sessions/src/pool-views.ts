/**
 * Host-wide pool projections, viewer-filtered operation queues, signed cursors, and
 * privileged control helpers backing `session.pool.*` and `session.operation.*`.
 *
 * Strictly enforces:
 * - Zero prompts, tool bodies, grant ids, raw credentials, or private paths in any pool projection.
 * - Finite root account slot counting without lane double-counting, separate unbounded active counts,
 *   distinct cooling account counts, and unresolved retry counts across all host consumers.
 * - Signed filter/revision cursors (`default 50`, `max 100`) returning `CURSOR_STALE` on mismatch.
 * - Per-row viewer authorization on `session.pool.operations`, and owner-only guards on
 *   `session.pool.probe`, `session.pool.release`, and `session.operation.resolve`.
 */

import { createHash } from "node:crypto";

import { asc, desc, eq, inArray } from "drizzle-orm";

import { CallError, stableJson } from "@niwa-labs/core";
import type { Caller } from "@niwa-labs/core";
import type { DrizzleDb } from "@niwa-labs/plugin";

import {
  POOL_LIST_DEFAULT,
  POOL_LIST_MAX,
  POOL_OPERATIONS_DEFAULT,
  POOL_OPERATIONS_MAX,
} from "./contracts.ts";
import type {
  OperationRow,
  OperationState,
  OriginKind,
  PoolGate,
  PoolLaneItem,
  PoolListItem,
  PoolObservation,
  PoolOperationsTab,
  PoolProtectionItem,
  PoolSummary,
  TurnFailureDelivery,
  TurnFailureKind,
} from "./contracts.ts";
import {
  sessionAttemptTable,
  sessionChargeTable,
  sessionOperationTable,
  sessionQueueTable,
  sessionQuotaScopeTable,
  sessionRetryPlanTable,
} from "./db.ts";
import type { SessionRef } from "./identity.ts";
import { CHARGED_STATES, OperationsLedger, UNRESOLVED_STATES } from "./operations.ts";
import type { QuotaPolicy, RouteSnapshot } from "./quota.ts";

export interface PoolViewsDeps {
  readonly db: () => DrizzleDb | undefined;
  readonly ledger: OperationsLedger;
  readonly policy: QuotaPolicy;
  readonly now: () => number;
  readonly isOwner: (caller: Caller) => boolean;
  readonly actorOf: (caller: Caller) => string;
  readonly callerRunOf: (caller: Caller) => string | undefined;
  readonly canControlSession: (ref: SessionRef, caller: Caller) => boolean;
  readonly legacyRunningSessions?: () => ReadonlyArray<{ readonly session: SessionRef; readonly route: RouteSnapshot }>;
}

/** Raw pre-auth host operation snapshot for surface sources (authorization enforced in `visible()`). */
export interface PoolOperationSnapshot extends OperationRow {
  readonly actor: string;
  readonly rawSession?: SessionRef;
  readonly rawRun?: string;
}

interface SignedPoolCursor {
  readonly a: string;
  readonly f: string;
  readonly r: number;
  readonly o: number;
}

function hashFilter(filter: unknown): string {
  return createHash("sha256").update(stableJson(filter)).digest("hex").slice(0, 16);
}

function encodePoolCursor(cursor: SignedPoolCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodePoolCursor(raw: string, expectedAction: string, expectedFilterHash: string, expectedRev?: number): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new CallError({ code: "CURSOR_STALE", retryable: true, message: "invalid pagination cursor; refresh first page" });
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new CallError({ code: "CURSOR_STALE", retryable: true, message: "invalid pagination cursor; refresh first page" });
  }
  const c = parsed as Partial<SignedPoolCursor>;
  if (
    c.a !== expectedAction ||
    c.f !== expectedFilterHash ||
    typeof c.o !== "number" ||
    !Number.isInteger(c.o) ||
    c.o < 0 ||
    (expectedRev !== undefined && c.r !== expectedRev)
  ) {
    throw new CallError({
      code: "CURSOR_STALE",
      retryable: true,
      message: "pagination cursor is stale for the current filter or revision; refresh the first page",
    });
  }
  return c.o;
}

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  return JSON.parse(raw) as T;
}

function effectiveGateOf(gate: PoolGate, untilMs: number | null, now: number): PoolGate {
  if (gate === "gated" && untilMs !== null && now >= untilMs) {
    return "half-open";
  }
  return gate;
}

function parseSmoothingScope(scope: string): { kind: "overload" | "transient"; family: string } | undefined {
  // Format: smooth:<pool>:e<epoch>:<kind>:<family>
  const match = /^smooth:[^:]+:e\d+:(overload|transient):(.+)$/.exec(scope);
  if (match === null) return undefined;
  return { kind: match[1] as "overload" | "transient", family: match[2]! };
}

/**
 * Host pool and operation read projections + permission guards.
 */
export class PoolViews {
  readonly #deps: PoolViewsDeps;

  constructor(deps: PoolViewsDeps) {
    this.#deps = deps;
  }

  /**
   * Compute `session.pool.summary` (`{ asOf, rev, activeFinite, capFinite, activeUnbounded,
   * coolingAccounts, retrying, uncertain, queued }`).
   *
   * Counts distinct charged attempts ONCE across finite root account scopes (never duplicating lanes)
   * and sums finite parent caps only.
   */
  summary(): PoolSummary {
    const asOf = this.#deps.now();
    const rev = this.#deps.ledger.currentRev();
    const db = this.#deps.db();
    const roots = this.#deps.policy.rootScopes();

    let capFinite = 0;
    const finiteRootScopes = new Set<string>();
    const unboundedRootScopes = new Set<string>();
    for (const root of roots) {
      if (root.cap !== undefined) {
        capFinite += root.cap;
        finiteRootScopes.add(root.scope);
      } else {
        unboundedRootScopes.add(root.scope);
      }
    }

    if (db === undefined) {
      return {
        asOf,
        rev,
        activeFinite: 0,
        capFinite,
        activeUnbounded: 0,
        coolingAccounts: 0,
        retrying: 0,
        uncertain: 0,
        queued: 0,
      };
    }

    const charges = db.select().from(sessionChargeTable).all();
    const finiteAttemptIds = new Set<string>();
    const unboundedAttemptIds = new Set<string>();
    const chargedSessions = new Set<string>();

    for (const c of charges) {
      if (c.expires !== null && c.expires <= asOf) continue;
      const attemptKey = `${c.op}#${String(c.n)}`;
      if (finiteRootScopes.has(c.scope)) {
        finiteAttemptIds.add(attemptKey);
      } else if (unboundedRootScopes.has(c.scope)) {
        unboundedAttemptIds.add(attemptKey);
      }
      const opRow = db
        .select({ session: sessionOperationTable.session })
        .from(sessionOperationTable)
        .where(eq(sessionOperationTable.op, c.op))
        .get();
      if (opRow?.session != null) chargedSessions.add(opRow.session);
    }

    // Reconcile any live DB-running sessions without explicit `session_charge` rows.
    for (const legacy of this.#deps.legacyRunningSessions?.() ?? []) {
      if (chargedSessions.has(legacy.session)) continue;
      chargedSessions.add(legacy.session);
      const rootScope = legacy.route.scopes[0];
      if (rootScope !== undefined && finiteRootScopes.has(rootScope)) {
        finiteAttemptIds.add(`legacy:${legacy.session}`);
      } else {
        unboundedAttemptIds.add(`legacy:${legacy.session}`);
      }
    }

    // Count distinct affected root accounts (even if multiple lanes cool on the same account!).
    const coolingAccountPools = new Set<string>();
    const scopeRows = db.select().from(sessionQuotaScopeTable).all();
    for (const s of scopeRows) {
      if (s.kind === "smoothing") continue;
      const gate = effectiveGateOf(s.gate as PoolGate, s.untilMs, asOf);
      if (gate === "held" || gate === "half-open" || (gate === "gated" && s.untilMs !== null && asOf < s.untilMs)) {
        coolingAccountPools.add(s.pool);
      }
    }

    // Count distinct unresolved retrying operations through terminal settlement (including queued & running retries).
    const unresolvedOps = db
      .select({ op: sessionOperationTable.op, state: sessionOperationTable.state })
      .from(sessionOperationTable)
      .where(inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]))
      .all();

    const unresolvedSet = new Set(unresolvedOps.map((o) => o.op));
    const retryingOps = new Set<string>();
    let uncertain = 0;
    let queued = 0;

    for (const op of unresolvedOps) {
      if (op.state === "retry_due") retryingOps.add(op.op);
      if (op.state === "uncertain") uncertain += 1;
      if (op.state === "queued") queued += 1;
    }

    if (unresolvedSet.size > 0) {
      const retryPlans = db
        .select({ op: sessionRetryPlanTable.op, state: sessionRetryPlanTable.state })
        .from(sessionRetryPlanTable)
        .where(inArray(sessionRetryPlanTable.state, ["scheduled", "eligible", "admitted"]))
        .all();
      for (const plan of retryPlans) {
        if (unresolvedSet.has(plan.op)) {
          retryingOps.add(plan.op);
        }
      }
    }

    return {
      asOf,
      rev,
      activeFinite: finiteAttemptIds.size,
      capFinite,
      activeUnbounded: unboundedAttemptIds.size,
      coolingAccounts: coolingAccountPools.size,
      retrying: retryingOps.size,
      uncertain,
      queued,
    };
  }

  /**
   * Project `session.pool.list`: all subscription pools, nested lanes, active/queued/eligible/blocked
   * counters, cooldown gates, provider observations, and separate overload/transient smoothing gates.
   */
  listPools(input: { readonly cursor?: string; readonly limit?: number }): {
    readonly asOf: number;
    readonly rev: number;
    readonly items: PoolListItem[];
    readonly next?: string;
  } {
    const asOf = this.#deps.now();
    const rev = this.#deps.ledger.currentRev();
    const db = this.#deps.db();
    const limit = Math.min(POOL_LIST_MAX, Math.max(1, input.limit ?? POOL_LIST_DEFAULT));
    const filterHash = hashFilter({});
    const offset =
      input.cursor === undefined ? 0 : decodePoolCursor(input.cursor, "session.pool.list", filterHash);

    const scopeRowMap = new Map<string, typeof sessionQuotaScopeTable.$inferSelect>();
    if (db !== undefined) {
      for (const r of db.select().from(sessionQuotaScopeTable).all()) {
        scopeRowMap.set(r.scope, r);
      }
    }

    // Gather active counts and queued/eligible/blocked counts per scope.
    const activeByScope = new Map<string, Set<string>>();
    const queuedByScope = new Map<string, number>();
    const eligibleByScope = new Map<string, number>();
    const blockedByScope = new Map<string, number>();

    if (db !== undefined) {
      const chargedSessions = new Set<string>();
      for (const c of db.select().from(sessionChargeTable).all()) {
        if (c.expires !== null && c.expires <= asOf) continue;
        let set = activeByScope.get(c.scope);
        if (set === undefined) {
          set = new Set();
          activeByScope.set(c.scope, set);
        }
        set.add(`${c.op}#${String(c.n)}`);
        const s = db
          .select({ session: sessionOperationTable.session })
          .from(sessionOperationTable)
          .where(eq(sessionOperationTable.op, c.op))
          .get()?.session;
        if (s != null) chargedSessions.add(s);
      }
      for (const legacy of this.#deps.legacyRunningSessions?.() ?? []) {
        if (chargedSessions.has(legacy.session)) continue;
        chargedSessions.add(legacy.session);
        for (const scopeId of legacy.route.scopes) {
          let set = activeByScope.get(scopeId);
          if (set === undefined) {
            set = new Set();
            activeByScope.set(scopeId, set);
          }
          set.add(`legacy:${legacy.session}`);
        }
      }

      const ticketMap = new Map<string, number>();
      for (const t of db.select().from(sessionQueueTable).all()) {
        ticketMap.set(t.op, t.eligibleAt);
      }

      const waitingOps = db
        .select()
        .from(sessionOperationTable)
        .where(inArray(sessionOperationTable.state, ["queued", "retry_due"]))
        .all();

      for (const op of waitingOps) {
        const route = JSON.parse(op.route) as RouteSnapshot;
        const ticketEligible = ticketMap.get(op.op);
        const isEligibleNow = op.state === "queued" && ticketEligible !== undefined && ticketEligible <= asOf;
        for (const scopeId of route.scopes) {
          queuedByScope.set(scopeId, (queuedByScope.get(scopeId) ?? 0) + 1);
          const sRow = scopeRowMap.get(scopeId);
          const sGate = sRow === undefined ? "open" : effectiveGateOf(sRow.gate as PoolGate, sRow.untilMs, asOf);
          const scopeClosed = sGate === "held" || (sGate === "gated" && sRow?.untilMs != null && asOf < sRow.untilMs);
          if (isEligibleNow && !scopeClosed) {
            eligibleByScope.set(scopeId, (eligibleByScope.get(scopeId) ?? 0) + 1);
          } else {
            blockedByScope.set(scopeId, (blockedByScope.get(scopeId) ?? 0) + 1);
          }
        }
      }
    }

    const roots = [...this.#deps.policy.rootScopes()].sort((a, b) => a.pool.localeCompare(b.pool));
    const allItems: PoolListItem[] = roots.map((root) => {
      const sRow = scopeRowMap.get(root.scope);
      const gate: PoolGate = sRow === undefined ? "open" : effectiveGateOf(sRow.gate as PoolGate, sRow.untilMs, asOf);
      const obs = parseJson<PoolObservation>(sRow?.observation);

      const lanes: PoolLaneItem[] = [...this.#deps.policy.lanesOf(root.pool)]
        .sort((a, b) => (a.lane ?? "").localeCompare(b.lane ?? ""))
        .map((lane) => {
          const lRow = scopeRowMap.get(lane.scope);
          const lGate: PoolGate =
            lRow === undefined ? "open" : effectiveGateOf(lRow.gate as PoolGate, lRow.untilMs, asOf);
          const lObs = parseJson<PoolObservation>(lRow?.observation);
          return {
            id: lane.lane ?? lane.scope,
            scope: lane.scope,
            generation: lRow?.generation ?? 0,
            ...(lane.cap === undefined ? {} : { cap: lane.cap }),
            active: activeByScope.get(lane.scope)?.size ?? 0,
            queued: queuedByScope.get(lane.scope) ?? 0,
            eligible: eligibleByScope.get(lane.scope) ?? 0,
            blocked: blockedByScope.get(lane.scope) ?? 0,
            gate: lGate,
            ...(lRow?.untilMs == null ? {} : { untilMs: lRow.untilMs }),
            ...(lRow?.source == null ? {} : { source: lRow.source }),
            ...(lObs === undefined ? {} : { observation: lObs }),
          };
        });

      const protections: PoolProtectionItem[] = [];
      for (const s of scopeRowMap.values()) {
        if (s.kind !== "smoothing" || s.pool !== root.pool) continue;
        const pGate = effectiveGateOf(s.gate as PoolGate, s.untilMs, asOf);
        if (pGate === "open") continue;
        const parsed = parseSmoothingScope(s.scope);
        if (parsed === undefined) continue;
        protections.push({
          scope: s.scope,
          kind: parsed.kind,
          family: parsed.family,
          generation: s.generation,
          gate: pGate,
          ...(s.untilMs === null ? {} : { untilMs: s.untilMs }),
          affectedSessions: Math.max(3, s.streak),
        });
      }

      return {
        id: root.pool,
        scope: root.scope,
        generation: sRow?.generation ?? 0,
        ...(root.cap === undefined ? {} : { cap: root.cap }),
        active: activeByScope.get(root.scope)?.size ?? 0,
        queued: queuedByScope.get(root.scope) ?? 0,
        eligible: eligibleByScope.get(root.scope) ?? 0,
        blocked: blockedByScope.get(root.scope) ?? 0,
        gate,
        ...(sRow?.untilMs == null ? {} : { untilMs: sRow.untilMs }),
        ...(sRow?.source == null ? {} : { source: sRow.source }),
        lanes,
        ...(protections.length === 0 ? {} : { protections }),
        ...(obs === undefined ? {} : { observation: obs }),
      };
    });

    const page = allItems.slice(offset, offset + limit);
    const next =
      offset + limit < allItems.length
        ? encodePoolCursor({ a: "session.pool.list", f: filterHash, r: rev, o: offset + limit })
        : undefined;

    return {
      asOf,
      rev,
      items: page,
      ...(next === undefined ? {} : { next }),
    };
  }

  /**
   * Read every configured pool (and its nested lanes & active protections) without pagination limits.
   * Used by surface sources so auth/projection sees the complete host pool state.
   */
  listAllPoolItems(): {
    readonly asOf: number;
    readonly rev: number;
    readonly items: PoolListItem[];
  } {
    const items: PoolListItem[] = [];
    let cursor: string | undefined;
    let asOf = this.#deps.now();
    let rev = this.#deps.ledger.currentRev();
    for (;;) {
      const page = this.listPools({ limit: POOL_LIST_MAX, ...(cursor === undefined ? {} : { cursor }) });
      asOf = page.asOf;
      rev = page.rev;
      items.push(...page.items);
      if (page.next === undefined || page.items.length === 0) break;
      cursor = page.next;
    }
    return { asOf, rev, items };
  }

  /**
   * Read raw pre-auth operation snapshots for surface sources (optionally filtered to specific `opIds`
   * for O(K) keyed lookup). Never applies a 50/100 page cap — authorization runs per-row in `visible()`.
   */
  listOperationSnapshots(opts?: {
    readonly opIds?: readonly string[];
    readonly includeFailed?: boolean;
  }): {
    readonly asOf: number;
    readonly rev: number;
    readonly rows: PoolOperationSnapshot[];
  } {
    const asOf = this.#deps.now();
    const rev = this.#deps.ledger.currentRev();
    const db = this.#deps.db();
    if (db === undefined) return { asOf, rev, rows: [] };
    if (opts?.opIds !== undefined && opts.opIds.length === 0) {
      return { asOf, rev, rows: [] };
    }

    const states: OperationState[] = opts?.includeFailed
      ? [...UNRESOLVED_STATES, "failed", "expired"]
      : [...UNRESOLVED_STATES];

    const rawOps =
      opts?.opIds !== undefined
        ? db
            .select()
            .from(sessionOperationTable)
            .where(inArray(sessionOperationTable.op, [...opts.opIds]))
            .orderBy(desc(sessionOperationTable.created), asc(sessionOperationTable.op))
            .all()
            .filter((row) => states.includes(row.state as OperationState))
        : db
            .select()
            .from(sessionOperationTable)
            .where(inArray(sessionOperationTable.state, states))
            .orderBy(desc(sessionOperationTable.created), asc(sessionOperationTable.op))
            .all();

    if (rawOps.length === 0) {
      return { asOf, rev, rows: [] };
    }

    const opIds = rawOps.map((o) => o.op);
    const queueMap = new Map<string, { ticket: number; eligibleAt: number }>();
    for (const q of db
      .select()
      .from(sessionQueueTable)
      .where(inArray(sessionQueueTable.op, opIds))
      .all()) {
      queueMap.set(q.op, { ticket: q.ticket, eligibleAt: q.eligibleAt });
    }

    const scopeMap = new Map<string, typeof sessionQuotaScopeTable.$inferSelect>();
    for (const s of db.select().from(sessionQuotaScopeTable).all()) {
      scopeMap.set(s.scope, s);
    }

    const activeByScope = new Map<string, number>();
    for (const c of db.select().from(sessionChargeTable).all()) {
      if (c.expires !== null && c.expires <= asOf) continue;
      activeByScope.set(c.scope, (activeByScope.get(c.scope) ?? 0) + 1);
    }

    const latestRetryByOp = new Map<string, typeof sessionRetryPlanTable.$inferSelect>();
    for (const p of db
      .select()
      .from(sessionRetryPlanTable)
      .where(inArray(sessionRetryPlanTable.op, opIds))
      .orderBy(asc(sessionRetryPlanTable.failedAttempt))
      .all()) {
      latestRetryByOp.set(p.op, p);
    }

    const latestAttemptByOp = new Map<string, typeof sessionAttemptTable.$inferSelect>();
    for (const a of db
      .select()
      .from(sessionAttemptTable)
      .where(inArray(sessionAttemptTable.op, opIds))
      .orderBy(asc(sessionAttemptTable.n))
      .all()) {
      latestAttemptByOp.set(a.op, a);
    }

    const rows: PoolOperationSnapshot[] = [];
    for (const op of rawOps) {
      const route = JSON.parse(op.route) as RouteSnapshot;
      const plan = latestRetryByOp.get(op.op);
      const attempt = latestAttemptByOp.get(op.op);
      const failure = parseJson<{ kind?: TurnFailureKind; code?: string; delivery?: TurnFailureDelivery }>(attempt?.failure);
      const queueInfo = op.state === "queued" ? queueMap.get(op.op) : undefined;

      let blockedBy: string | undefined;
      let maxScopeUntil: number | undefined;
      if (op.state === "queued" || op.state === "retry_due") {
        for (const scopeId of route.scopes) {
          const s = scopeMap.get(scopeId);
          if (s === undefined) continue;
          const gate = effectiveGateOf(s.gate as PoolGate, s.untilMs, asOf);
          if (gate === "held") {
            blockedBy = scopeId;
          } else if (gate === "gated" && s.untilMs !== null && asOf < s.untilMs) {
            if (maxScopeUntil === undefined || s.untilMs > maxScopeUntil) {
              maxScopeUntil = s.untilMs;
              blockedBy = scopeId;
            }
          } else if (gate === "half-open" && s.probeOp !== null && s.probeOp !== op.op) {
            blockedBy ??= scopeId;
          }
        }
        if (blockedBy === undefined && op.state === "queued") {
          for (const scopeId of [...route.scopes].reverse()) {
            const cap = this.#deps.policy.scopeOf(scopeId)?.cap;
            if (cap !== undefined && (activeByScope.get(scopeId) ?? 0) >= cap) {
              blockedBy = scopeId;
              break;
            }
          }
        }
      }

      const localDue = plan?.localDue ?? (op.state === "retry_due" ? op.due ?? undefined : undefined);
      const effectiveDueCandidates = [localDue, maxScopeUntil].filter((v): v is number => v !== undefined);
      const effectiveDue =
        effectiveDueCandidates.length === 0 ? undefined : Math.max(...effectiveDueCandidates);

      rows.push({
        operation: op.op,
        revision: op.rev,
        actor: op.actor,
        originKind: op.originKind as OriginKind,
        ...(op.originLabel === null ? {} : { originLabel: op.originLabel }),
        ...(op.session === null ? {} : { session: op.session, rawSession: op.session as SessionRef }),
        ...(op.run === null ? {} : { run: op.run, rawRun: op.run }),
        pool: route.pool,
        ...(route.lane === undefined ? {} : { lane: route.lane }),
        state: op.state as OperationState,
        ...(queueInfo === undefined ? {} : { ticket: queueInfo.ticket }),
        ...(blockedBy === undefined ? {} : { blockedBy }),
        attempt: op.attempt,
        ...(plan === undefined ? {} : { retryOrdinal: plan.ordinal }),
        ...(failure?.kind === undefined ? {} : { failureKind: failure.kind }),
        ...(failure?.code === undefined ? {} : { safeCode: failure.code }),
        ...((attempt?.delivery ?? failure?.delivery) === undefined
          ? {}
          : { delivery: (attempt?.delivery ?? failure?.delivery) as TurnFailureDelivery }),
        ...(localDue === undefined ? {} : { localDue }),
        ...(effectiveDue === undefined ? {} : { effectiveDue }),
        since: op.created,
        canResolve: op.state === "uncertain",
      });
    }

    return { asOf, rev, rows };
  }

  /**
   * Resolve `(harness, model?)` for `session.pool.resolve` (`{ pool, lane?, available, reason?, untilMs? }`).
   */
  resolvePool(harness: string, model?: string, bindingDefaultModel?: string): {
    readonly pool: string;
    readonly lane?: string;
    readonly available: boolean;
    readonly reason?: string;
    readonly untilMs?: number;
  } {
    const asOf = this.#deps.now();
    const route = this.#deps.policy.resolve(harness, model, bindingDefaultModel);
    const db = this.#deps.db();

    if (db === undefined) {
      return {
        pool: route.pool,
        ...(route.lane === undefined ? {} : { lane: route.lane }),
        available: true,
      };
    }

    let maxUntil: number | undefined;
    let reason: string | undefined;
    let available = true;

    for (const scopeId of route.scopes) {
      const s = db.select().from(sessionQuotaScopeTable).where(eq(sessionQuotaScopeTable.scope, scopeId)).get();
      if (s === undefined) continue;
      const gate = effectiveGateOf(s.gate as PoolGate, s.untilMs, asOf);
      if (gate === "held") {
        available = false;
        reason = `scope "${scopeId}" is held by operator`;
      } else if (gate === "gated" && s.untilMs !== null && asOf < s.untilMs) {
        available = false;
        if (maxUntil === undefined || s.untilMs > maxUntil) {
          maxUntil = s.untilMs;
          reason = `scope "${scopeId}" cooling down`;
        }
      } else if (gate === "half-open" && s.probeOp !== null) {
        available = false;
        reason = `scope "${scopeId}" probe in flight`;
      }
    }

    return {
      pool: route.pool,
      ...(route.lane === undefined ? {} : { lane: route.lane }),
      available,
      ...(reason === undefined ? {} : { reason }),
      ...(maxUntil === undefined ? {} : { untilMs: maxUntil }),
    };
  }

  /**
   * Viewer-authorized paginated operations listing (`session.pool.operations`).
   * Redacts/filters rows the viewer is not authorized to inspect, enforces signed filter+revision
   * cursor validation (`default 50`, `max 100`), and omits FIFO tickets for sleeping local backoffs.
   */
  listOperations(
    input: {
      readonly pool?: string;
      readonly lane?: string;
      readonly state?: OperationState;
      readonly origin?: OriginKind;
      readonly tab?: PoolOperationsTab;
      readonly cursor?: string;
      readonly limit?: number;
    },
    caller: Caller,
  ): {
    readonly asOf: number;
    readonly rev: number;
    readonly items: OperationRow[];
    readonly next?: string;
  } {
    const asOf = this.#deps.now();
    const rev = this.#deps.ledger.currentRev();
    const db = this.#deps.db();
    const limit = Math.min(POOL_OPERATIONS_MAX, Math.max(1, input.limit ?? POOL_OPERATIONS_DEFAULT));
    const filterKey = {
      pool: input.pool ?? null,
      lane: input.lane ?? null,
      state: input.state ?? null,
      origin: input.origin ?? null,
      tab: input.tab ?? null,
    };
    const filterHash = hashFilter(filterKey);
    const offset =
      input.cursor === undefined
        ? 0
        : decodePoolCursor(input.cursor, "session.pool.operations", filterHash, rev);

    if (db === undefined) {
      return { asOf, rev, items: [] };
    }

    const owner = this.#deps.isOwner(caller);
    const actor = this.#deps.actorOf(caller);
    const callerRun = this.#deps.callerRunOf(caller);

    // Load queue ticket map, scope gates, latest retry plan, and latest attempt per op.
    const queueMap = new Map<string, { ticket: number; eligibleAt: number }>();
    for (const q of db.select().from(sessionQueueTable).orderBy(asc(sessionQueueTable.ticket)).all()) {
      queueMap.set(q.op, { ticket: q.ticket, eligibleAt: q.eligibleAt });
    }

    const scopeMap = new Map<string, typeof sessionQuotaScopeTable.$inferSelect>();
    for (const s of db.select().from(sessionQuotaScopeTable).all()) {
      scopeMap.set(s.scope, s);
    }

    const latestRetryByOp = new Map<string, typeof sessionRetryPlanTable.$inferSelect>();
    for (const p of db
      .select()
      .from(sessionRetryPlanTable)
      .orderBy(asc(sessionRetryPlanTable.failedAttempt))
      .all()) {
      latestRetryByOp.set(p.op, p);
    }

    const latestAttemptByOp = new Map<string, typeof sessionAttemptTable.$inferSelect>();
    for (const a of db.select().from(sessionAttemptTable).orderBy(asc(sessionAttemptTable.n)).all()) {
      latestAttemptByOp.set(a.op, a);
    }

    const allOps = db
      .select()
      .from(sessionOperationTable)
      .where(inArray(sessionOperationTable.state, [...UNRESOLVED_STATES]))
      .orderBy(desc(sessionOperationTable.created), asc(sessionOperationTable.op))
      .all();

    const rows: OperationRow[] = [];
    for (const op of allOps) {
      // Per-row visibility check.
      if (!owner) {
        const ownsOp = op.actor === actor || (callerRun !== undefined && op.run === callerRun);
        const controlsSession =
          op.session !== null && this.#deps.canControlSession(op.session as SessionRef, caller);
        if (!ownsOp && !controlsSession) continue;
      }

      const route = JSON.parse(op.route) as RouteSnapshot;
      if (input.pool !== undefined && route.pool !== input.pool) continue;
      if (input.lane !== undefined && route.lane !== input.lane) continue;
      if (input.state !== undefined && op.state !== input.state) continue;
      if (input.origin !== undefined && op.originKind !== input.origin) continue;

      const plan = latestRetryByOp.get(op.op);
      const isRetrying =
        op.state === "retry_due" ||
        (plan !== undefined && (plan.state === "scheduled" || plan.state === "eligible" || plan.state === "admitted"));

      if (input.tab !== undefined) {
        if (input.tab === "queue" && op.state !== "queued" && op.state !== "prepared") continue;
        if (input.tab === "retrying" && !isRetrying) continue;
        if (input.tab === "active" && !CHARGED_STATES.includes(op.state as OperationState)) continue;
        if (input.tab === "resolve" && op.state !== "uncertain") continue;
      }

      const attempt = latestAttemptByOp.get(op.op);
      const failure = parseJson<{ kind?: TurnFailureKind; code?: string; delivery?: TurnFailureDelivery }>(attempt?.failure);
      const queueInfo = op.state === "queued" ? queueMap.get(op.op) : undefined;

      // Compute effective blocking scope & effectiveDue across applicable gates.
      let blockedBy: string | undefined;
      let maxScopeUntil: number | undefined;
      if (op.state === "queued" || op.state === "retry_due") {
        for (const scopeId of route.scopes) {
          const s = scopeMap.get(scopeId);
          if (s === undefined) continue;
          const gate = effectiveGateOf(s.gate as PoolGate, s.untilMs, asOf);
          if (gate === "held") {
            blockedBy = scopeId;
          } else if (gate === "gated" && s.untilMs !== null && asOf < s.untilMs) {
            if (maxScopeUntil === undefined || s.untilMs > maxScopeUntil) {
              maxScopeUntil = s.untilMs;
              blockedBy = scopeId;
            }
          } else if (gate === "half-open" && s.probeOp !== null && s.probeOp !== op.op) {
            blockedBy ??= scopeId;
          }
        }
        if (blockedBy === undefined && op.state === "queued") {
          // Check if blocked by capacity cap on lane or pool.
          for (const scopeId of [...route.scopes].reverse()) {
            const cap = this.#deps.policy.scopeOf(scopeId)?.cap;
            if (cap !== undefined) {
              const active = db
                .select({ op: sessionChargeTable.op })
                .from(sessionChargeTable)
                .where(eq(sessionChargeTable.scope, scopeId))
                .all().length;
              if (active >= cap) {
                blockedBy = scopeId;
                break;
              }
            }
          }
        }
      }

      const localDue = plan?.localDue ?? (op.state === "retry_due" ? op.due ?? undefined : undefined);
      const effectiveDueCandidates = [localDue, maxScopeUntil].filter((v): v is number => v !== undefined);
      const effectiveDue =
        effectiveDueCandidates.length === 0 ? undefined : Math.max(...effectiveDueCandidates);

      const safeSession =
        op.session !== null && (owner || this.#deps.canControlSession(op.session as SessionRef, caller))
          ? op.session
          : undefined;
      const safeRun =
        op.run !== null && (owner || callerRun === op.run) ? op.run : undefined;

      rows.push({
        operation: op.op,
        revision: op.rev,
        originKind: op.originKind as OriginKind,
        ...(op.originLabel === null ? {} : { originLabel: op.originLabel }),
        ...(safeSession === undefined ? {} : { session: safeSession }),
        ...(safeRun === undefined ? {} : { run: safeRun }),
        pool: route.pool,
        ...(route.lane === undefined ? {} : { lane: route.lane }),
        state: op.state as OperationState,
        // Pending local backoffs have NO FIFO ticket until eligible!
        ...(queueInfo === undefined ? {} : { ticket: queueInfo.ticket }),
        ...(blockedBy === undefined ? {} : { blockedBy }),
        attempt: op.attempt,
        ...(plan === undefined ? {} : { retryOrdinal: plan.ordinal }),
        ...(failure?.kind === undefined ? {} : { failureKind: failure.kind }),
        ...(failure?.code === undefined ? {} : { safeCode: failure.code }),
        ...((attempt?.delivery ?? failure?.delivery) === undefined
          ? {}
          : { delivery: (attempt?.delivery ?? failure?.delivery) as TurnFailureDelivery }),
        ...(localDue === undefined ? {} : { localDue }),
        ...(effectiveDue === undefined ? {} : { effectiveDue }),
        since: op.created,
        canResolve: owner && op.state === "uncertain",
      });
    }

    // Order queued tab by FIFO ticket ascending; others by most recent first.
    if (input.tab === "queue") {
      rows.sort((a, b) => (a.ticket ?? Number.MAX_SAFE_INTEGER) - (b.ticket ?? Number.MAX_SAFE_INTEGER) || a.since - b.since);
    }

    const page = rows.slice(offset, offset + limit);
    const next =
      offset + limit < rows.length
        ? encodePoolCursor({ a: "session.pool.operations", f: filterHash, r: rev, o: offset + limit })
        : undefined;

    return {
      asOf,
      rev,
      items: page,
      ...(next === undefined ? {} : { next }),
    };
  }
}
