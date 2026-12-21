/**
 * Surface sources, glance slices, and UI module manifest for `@niwa-labs/sessions`.
 *
 * Pure server module (zero React, `@niwa-labs/ui`, `@niwa-labs/ui-kit`, or `./ui/*` imports):
 * - Exports `poolRows` (`"pools.operations.source"`) for host-level `defineSlice` composition (§2.5).
 * - Materializes ALL sessions from SQLite `sessions` without any 64-item pre-auth cap, with O(K)
 *   keyed `lookup(keys, at)` and exact auth-before-count in `visible(auth, row)`.
 * - Drives live pool capacity/cooldown, operation, and pending turn-ask updates via in-memory
 *   `listen()` hooks with ZERO journal writes on cooldown entry, cooldown expiry, or ask transitions.
 * - Exposes all 8 canonical glance slices (`sessions.running/questions/tree/mcp/spend`,
 *   `pools.capacity/cooling/operations`) and all 5 trusted screens in `sessionsUiModule()`.
 */

import { realpathSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";

import { runIdOfPrincipal } from "@niwa-labs/core";
import type { Caller, Timestamp } from "@niwa-labs/core";
import type { DrizzleDb } from "@niwa-labs/plugin";
import {
  boundProgressTree,
  computeKimiCpm,
  defineSlice,
  defineSource,
  defineUiModule,
  redactProgressForAudience,
  sanitizeToolLabelForModel,
  target,
  type Change,
  type Commit,
  type Item,
  type KimiSegmentInput,
  type Measure,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ReadContext,
  type ResolvedScope,
  type SliceSpec,
  type Source,
  type SourceId,
  type UiModule,
} from "@niwa-labs/surface/contract";

import { SUBMIT_ANSWER_ACTION, type PendingAskSummary, type PendingTurnAsks } from "./ask.ts";
import {
  PoolOperationsTabSchema,
  SessionStateSchema,
  type McpServerStatus,
  type OperationState,
  type OriginKind,
  type PoolGate,
  type PoolListItem,
  type PoolObservation,
  type TurnFailureDelivery,
  type TurnFailureKind,
  type UsageTotals,
} from "./contracts.ts";
import {
  decodeSessionRow,
  sessionRoundFactTable,
  sessionsTable,
  sessionToolFactTable,
  type SessionRow,
} from "./db.ts";
import type { NiwaSessionId, SessionRef } from "./identity.ts";
import type { LifeState } from "./life.ts";
import type { OperationsLedger } from "./operations.ts";
import type { PoolOperationSnapshot, PoolViews } from "./pool-views.ts";
import {
  SessionActivity,
  SessionAdmissionChanged,
  SessionAdvisor,
  SessionAskStarted,
  SessionBelongs,
  SessionCompacted,
  SessionDetached,
  SessionDispatchDue,
  SessionEnded,
  SessionGoal,
  SessionMarked,
  SessionMcpStatus,
  SessionModel,
  SessionOperationCancelled,
  SessionOperationQueued,
  SessionOperationReady,
  SessionOperationUncertain,
  SessionPoolChanged,
  SessionPoolControlled,
  SessionProviderObserved,
  SessionRetryChanged,
  SessionStarted,
  SessionSubagent,
  SessionToolDelta,
  SessionTransferred,
  SessionTurnEnded,
  SessionTurnStarted,
  SessionUnknownVariant,
} from "./records.ts";

// ---------------------------------------------------------------------------
// Canonical Source IDs & Decision Keys
// ---------------------------------------------------------------------------

export const SESSIONS_SOURCE_ID = "sessions.source" as const;
export const SESSIONS_QUESTIONS_SOURCE_ID = "sessions.questions.source" as const;
export const POOLS_SCOPES_SOURCE_ID = "pools.scopes.source" as const;
export const POOLS_OPERATIONS_SOURCE_ID = "pools.operations.source" as const;

/**
 * Canonical source reference for host-level `surfaces({ slices: [defineSlice({ source: poolRows, ... })] })`
 * composition.
 */
export const poolRows: SourceId = POOLS_OPERATIONS_SOURCE_ID;

/** Canonical decision deduplication key for uncertain pool operations. */
export function operationDecisionKey(op: string): string {
  return `operation:${op}`;
}

/** Canonical decision deduplication key for open turn-bound session questions. */
export function questionDecisionKey(id: string): string {
  return `session-question:${id}`;
}

const SESSION_CATALOG_RECORD_TYPES = new Set<string>([
  SessionStarted.name,
  SessionModel.name,
  SessionTurnStarted.name,
  SessionTurnEnded.name,
  SessionActivity.name,
  SessionToolDelta.name,
  SessionAdvisor.name,
  SessionSubagent.name,
  SessionMcpStatus.name,
  SessionUnknownVariant.name,
  SessionCompacted.name,
  SessionDetached.name,
  SessionEnded.name,
  SessionGoal.name,
  SessionTransferred.name,
  SessionBelongs.name,
  SessionMarked.name,
]);

const POOL_SCOPE_RECORD_TYPES = new Set<string>([
  SessionPoolChanged.name,
  SessionProviderObserved.name,
  SessionPoolControlled.name,
  SessionAdmissionChanged.name,
  SessionRetryChanged.name,
]);

const POOL_OPERATION_RECORD_TYPES = new Set<string>([
  SessionOperationQueued.name,
  SessionOperationReady.name,
  SessionAdmissionChanged.name,
  SessionOperationCancelled.name,
  SessionOperationUncertain.name,
  SessionDispatchDue.name,
  SessionRetryChanged.name,
]);

const SQL_IN_CHUNK_SIZE = 500;

// ---------------------------------------------------------------------------
// Surface Row Types
// ---------------------------------------------------------------------------

export interface SessionTelemetryNode {
  readonly id: NiwaSessionId;
  readonly ref: SessionRef;
  readonly harness: string;
  readonly model?: string;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly state: LifeState;
  readonly rounds: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly activeTool?: string;
  readonly children?: readonly SessionTelemetryNode[];
}

export interface SessionSurfaceRow {
  readonly id: NiwaSessionId;
  readonly ref: SessionRef;
  readonly harness: string;
  readonly nativeId: string;
  readonly state: LifeState;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly parentSessionId?: NiwaSessionId;
  readonly cwd?: string;
  readonly realCwd?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number;
  readonly lastActivityAt?: number;
  readonly stateUpdatedAt: number;
  readonly usage?: UsageTotals;
  readonly mcpServers?: readonly McpServerStatus[];
  readonly endedReason?: string;
  readonly endedAt?: number;
  readonly rounds: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly activeTool?: string;
  readonly treeChildren?: readonly SessionTelemetryNode[];
  readonly parentSummary?: SessionTelemetryNode;
  /** Whether this session is internal background work (`sessions.running` reports origin system). */
  readonly background?: boolean;
}

export interface SessionSafeRow {
  readonly id: NiwaSessionId;
  readonly ref: SessionRef;
  readonly harness: string;
  readonly state: LifeState;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly parentSessionId?: NiwaSessionId;
  readonly cwd?: string;
  /** Internal normalized realpath used strictly for `inScope()` matching (never leaked in redacted titles). */
  readonly realCwd?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly startedAt: number;
  readonly lastActivityAt?: number;
  readonly usage?: UsageTotals;
  readonly mcpServers?: readonly McpServerStatus[];
  readonly rounds: number;
  readonly turns: number;
  readonly toolCalls: number;
  readonly activeTool?: string;
  readonly treeChildren?: readonly SessionTelemetryNode[];
  readonly parentSummary?: SessionTelemetryNode;
  readonly redacted: boolean;
  /** Whether this session is internal background work (`sessions.running` reports origin system). */
  readonly background?: boolean;
}

export interface SessionQuestionSurfaceRow {
  readonly id: string;
  readonly session: SessionRef;
  readonly sessionId?: NiwaSessionId;
  readonly harness?: string;
  readonly run?: string;
  readonly parentSession?: SessionRef;
  readonly cwd?: string;
  readonly realCwd?: string;
  readonly registeredAt: number;
  readonly delivered: boolean;
  readonly turn?: number;
}

export interface SessionQuestionSafeRow {
  readonly id: string;
  readonly session: SessionRef;
  readonly sessionId?: NiwaSessionId;
  readonly harness?: string;
  readonly run?: string;
  readonly realCwd?: string;
  readonly registeredAt: number;
  readonly delivered: boolean;
  readonly turn?: number;
  readonly redacted: boolean;
}

export interface PoolScopeSurfaceRow {
  readonly scope: string;
  readonly id: string;
  readonly pool: string;
  readonly lane?: string;
  readonly kind: "pool" | "lane" | "protection";
  readonly protectionKind?: "overload" | "transient";
  readonly family?: string;
  readonly affectedSessions?: number;
  readonly generation: number;
  /** Finite slot limit (`number >= 0`) vs unbounded (`null`). Never conflate unbounded with `0`. */
  readonly limit: number | null;
  readonly active: number;
  readonly queued: number;
  readonly eligible: number;
  readonly blocked: number;
  readonly gate: PoolGate;
  readonly untilMs?: number;
  readonly source?: string;
  readonly observation?: PoolObservation;
}

export interface PoolScopeSafeRow extends PoolScopeSurfaceRow {
  readonly redacted: boolean;
}

export interface PoolOperationSurfaceRow extends PoolOperationSnapshot {
  readonly id: string;
  readonly decisionKey?: string;
}

export interface PoolOperationSafeRow {
  readonly id: string;
  readonly operation: string;
  readonly revision: number;
  readonly originKind: OriginKind;
  readonly originLabel?: string;
  readonly session?: string;
  readonly run?: string;
  readonly pool: string;
  readonly lane?: string;
  readonly state: OperationState;
  readonly ticket?: number;
  readonly blockedBy?: string;
  readonly attempt: number;
  readonly retryOrdinal?: number;
  readonly failureKind?: TurnFailureKind;
  readonly safeCode?: string;
  readonly delivery?: TurnFailureDelivery;
  readonly localDue?: number;
  readonly effectiveDue?: number;
  readonly since: number;
  readonly canResolve: boolean;
  readonly decisionKey?: string;
  readonly redacted: boolean;
}

// ---------------------------------------------------------------------------
// Path & Scope Helpers
// ---------------------------------------------------------------------------

function safeRealpath(pathValue: string, cache?: Map<string, string>): string {
  const cached = cache?.get(pathValue);
  if (cached !== undefined) return cached;
  let resolved: string;
  try {
    resolved = realpathSync(pathValue);
  } catch {
    resolved = resolve(pathValue);
  }
  cache?.set(pathValue, resolved);
  return resolved;
}

function pathWithin(candidate: string, base: string): boolean {
  if (candidate === base) return true;
  const prefix = base.endsWith(sep) ? base : `${base}${sep}`;
  return candidate.startsWith(prefix);
}

function matchesProjectOrCwdScope(scope: ResolvedScope, realCwd: string | undefined): boolean {
  if (scope.kind === "empty") return false;
  if (scope.kind === "project") {
    if (realCwd === undefined) return false;
    const baseCandidates: string[] = [];
    if (scope.worktree !== undefined && scope.worktree.startsWith(sep)) {
      baseCandidates.push(safeRealpath(scope.worktree));
    }
    if (scope.rootPath !== undefined) {
      baseCandidates.push(safeRealpath(scope.rootPath));
    }
    if (baseCandidates.length === 0 && scope.cwd !== undefined) {
      baseCandidates.push(safeRealpath(scope.cwd));
    }
    if (baseCandidates.length === 0) return false;
    return baseCandidates.some((base) => pathWithin(realCwd, base));
  }
  if (scope.kind === "global") {
    if (scope.cwd !== undefined) {
      if (realCwd === undefined) return false;
      return pathWithin(realCwd, safeRealpath(scope.cwd));
    }
    return true;
  }
  return true;
}

function chunkValues<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    out.push(values.slice(i, i + size));
  }
  return out;
}

function formatUsdAmount(costUsd: number): string {
  if (costUsd < 0.01) return costUsd.toFixed(4);
  return costUsd.toFixed(2);
}

interface SessionFactTelemetry {
  rounds: number;
  toolCalls: number;
  activeTool?: string;
}

function loadSessionTelemetry(
  db: DrizzleDb,
  filterRefs?: readonly string[],
): Map<string, SessionFactTelemetry> {
  const out = new Map<string, SessionFactTelemetry>();
  const ensure = (ref: string): SessionFactTelemetry => {
    let entry = out.get(ref);
    if (entry === undefined) {
      entry = { rounds: 0, toolCalls: 0 };
      out.set(ref, entry);
    }
    return entry;
  };

  try {
    if (filterRefs === undefined) {
      const roundRows = db
        .select({
          session: sessionRoundFactTable.session,
          rounds: sql<number>`count(*)`,
        })
        .from(sessionRoundFactTable)
        .groupBy(sessionRoundFactTable.session)
        .all();
      for (const r of roundRows) {
        ensure(r.session).rounds = Number(r.rounds);
      }

      const toolRows = db
        .select({
          session: sessionToolFactTable.session,
          calls: sql<number>`count(*)`,
        })
        .from(sessionToolFactTable)
        .groupBy(sessionToolFactTable.session)
        .all();
      for (const r of toolRows) {
        ensure(r.session).toolCalls = Number(r.calls);
      }

      const pendingRows = db
        .select({
          session: sessionToolFactTable.session,
          tool: sessionToolFactTable.tool,
          started: sessionToolFactTable.started,
        })
        .from(sessionToolFactTable)
        .where(or(eq(sessionToolFactTable.status, "pending"), isNull(sessionToolFactTable.ended)))
        .orderBy(desc(sessionToolFactTable.started))
        .all();
      for (const r of pendingRows) {
        const entry = ensure(r.session);
        if (entry.activeTool === undefined) entry.activeTool = r.tool;
      }
    } else if (filterRefs.length > 0) {
      for (const chunk of chunkValues([...new Set(filterRefs)], SQL_IN_CHUNK_SIZE)) {
        const roundRows = db
          .select({
            session: sessionRoundFactTable.session,
            rounds: sql<number>`count(*)`,
          })
          .from(sessionRoundFactTable)
          .where(inArray(sessionRoundFactTable.session, chunk))
          .groupBy(sessionRoundFactTable.session)
          .all();
        for (const r of roundRows) {
          ensure(r.session).rounds = Number(r.rounds);
        }

        const toolRows = db
          .select({
            session: sessionToolFactTable.session,
            calls: sql<number>`count(*)`,
          })
          .from(sessionToolFactTable)
          .where(inArray(sessionToolFactTable.session, chunk))
          .groupBy(sessionToolFactTable.session)
          .all();
        for (const r of toolRows) {
          ensure(r.session).toolCalls = Number(r.calls);
        }

        const activeToolRows = db
          .select({
            session: sessionToolFactTable.session,
            tool: sessionToolFactTable.tool,
          })
          .from(sessionToolFactTable)
          .where(
            and(
              inArray(sessionToolFactTable.session, chunk),
              or(eq(sessionToolFactTable.status, "pending"), isNull(sessionToolFactTable.ended)),
            ),
          )
          .orderBy(desc(sessionToolFactTable.started))
          .all();
        for (const r of activeToolRows) {
          const entry = ensure(r.session);
          if (entry.activeTool === undefined) entry.activeTool = r.tool;
        }
      }
    }
  } catch {
    // Gracefully skip if a minimal test DB only created `sessions`.
  }

  return out;
}

function lifeToProgressState(state: LifeState): ProgressNodeState {
  switch (state) {
    case "running":
      return "active";
    case "ended":
      return "done";
    case "idle":
    case "unknown":
      return "waiting";
  }
}

function sessionNodeTitle(node: Pick<SessionTelemetryNode, "id" | "harness" | "model">, redacted: boolean): string {
  if (redacted) return node.id;
  return node.model ? `${node.harness} · ${node.model} (${node.id})` : `${node.harness} (${node.id})`;
}

function buildSessionProgress(
  root: SessionTelemetryNode,
  audience: ReadContext["audience"],
  redacted: boolean,
): ProgressSummary {
  const segments: KimiSegmentInput[] = [];
  const visited = new Set<string>();

  const collect = (node: SessionTelemetryNode, parentId: string | undefined, depth: number): void => {
    if (visited.has(node.id) || depth > 3) return;
    visited.add(node.id);
    const state = lifeToProgressState(node.state);
    const hasRounds = node.rounds > 0;
    const hasTurns = node.turns > 0;
    segments.push({
      id: node.id,
      title: sessionNodeTitle(node, redacted),
      owner: node.harness,
      state,
      predecessors: parentId === undefined ? [] : [parentId],
      ...(hasRounds ? { rounds: node.rounds } : {}),
      ...(hasTurns || hasRounds ? { turns: Math.max(node.turns, hasRounds ? 1 : 0) } : {}),
      toolCalls: node.toolCalls,
      coverage: hasRounds ? "exact" : hasTurns ? "turn-fallback" : "lower-bound",
    });
    if (depth < 3 && node.children !== undefined) {
      for (const child of node.children) {
        collect(child, node.id, depth + 1);
      }
    }
  };

  collect(root, undefined, 1);
  const cpm = computeKimiCpm(segments);

  const builtVisited = new Set<string>();
  const toNode = (node: SessionTelemetryNode, depth: number): ProgressNode | null => {
    if (builtVisited.has(node.id) || depth > 3) return null;
    builtVisited.add(node.id);
    const children: ProgressNode[] = [];
    if (depth < 3 && node.children !== undefined) {
      for (const child of node.children) {
        const mapped = toNode(child, depth + 1);
        if (mapped !== null) children.push(mapped);
      }
    }
    const activeTool =
      node.state === "running" && node.activeTool !== undefined ? node.activeTool : undefined;
    return {
      id: node.id,
      title: sessionNodeTitle(node, redacted),
      state: lifeToProgressState(node.state),
      ...(cpm.criticalSet.has(node.id) ? { critical: true } : {}),
      ...(node.rounds > 0 ? { rounds: node.rounds } : {}),
      ...(node.toolCalls > 0 ? { toolCalls: node.toolCalls } : {}),
      ...(activeTool === undefined ? {} : { activeTool }),
      owner: node.harness,
      ...(children.length > 0 ? { children } : {}),
    };
  };

  const rootNode = toNode(root, 1);
  const bottleneck = cpm.bottlenecks[0];

  const summary: ProgressSummary = {
    unit: cpm.unit,
    criticalSteps: cpm.criticalSteps,
    totalWork: cpm.totalWork,
    parallelism: cpm.parallelism,
    ...(cpm.toolCalls > 0 ? { toolCalls: cpm.toolCalls } : {}),
    ...(bottleneck === undefined ? {} : { bottleneck }),
    tree: boundProgressTree(rootNode === null ? [] : [rootNode]),
  };

  return redactProgressForAudience(summary, audience);
}

function selfTelemetryNode(row: SessionSafeRow): SessionTelemetryNode {
  return {
    id: row.id,
    ref: row.ref,
    harness: row.harness,
    ...(row.model === undefined ? {} : { model: row.model }),
    ...(row.run === undefined ? {} : { run: row.run }),
    ...(row.parentSession === undefined ? {} : { parentSession: row.parentSession }),
    state: row.state,
    rounds: row.rounds,
    turns: row.turns,
    toolCalls: row.toolCalls,
    ...(row.activeTool === undefined ? {} : { activeTool: row.activeTool }),
    ...(row.treeChildren !== undefined && row.treeChildren.length > 0
      ? { children: row.treeChildren }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Dependencies & Surface Factory
// ---------------------------------------------------------------------------

export interface SessionsSurfaceDeps {
  readonly db: () => DrizzleDb | undefined;
  readonly bootedAt: Timestamp;
  readonly pendingAsks: PendingTurnAsks;
  readonly ledger: OperationsLedger;
  readonly poolViews: Pick<PoolViews, "listAllPoolItems" | "listOperationSnapshots">;
  readonly actorOf: (caller: Caller) => string;
  readonly callerRunOf: (caller: Caller) => string | undefined;
  readonly sessionOfMark: (mark: string) => SessionRef | undefined;
  readonly canControlSession: (ref: SessionRef, caller: Caller) => boolean;
}

export interface SessionsSurfaceBundle {
  readonly sources: {
    readonly sessions: Source<string, SessionSurfaceRow, SessionSafeRow>;
    readonly questions: Source<string, SessionQuestionSurfaceRow, SessionQuestionSafeRow>;
    readonly poolScopes: Source<string, PoolScopeSurfaceRow, PoolScopeSafeRow>;
    readonly poolOperations: Source<string, PoolOperationSurfaceRow, PoolOperationSafeRow>;
  };
  readonly allSources: readonly Source<any, any, any>[];
  readonly slices: readonly SliceSpec<any>[];
  readonly uiModule: UiModule;
}

/** Build all 4 sessions/pools `Source`s, all 8 glance `SliceSpec`s, and the `sessions` UI module manifest. */
export function createSessionsSurface(deps: SessionsSurfaceDeps): SessionsSurfaceBundle {
  const decodeSessionsBatch = (
    rows: readonly SessionRow[],
    db: DrizzleDb,
    opts: { readonly fullSnapshot?: boolean } = {},
  ): SessionSurfaceRow[] => {
    const pathCache = new Map<string, string>();
    const rawByRef = new Map<string, SessionRow>();
    const idByRef = new Map<string, NiwaSessionId>();
    for (const row of rows) {
      rawByRef.set(row.ref, row);
      idByRef.set(row.ref, row.id as NiwaSessionId);
    }

    // Resolve any parentSession refs not already in this batch via a single indexed IN query.
    const missingParents = new Set<string>();
    for (const row of rows) {
      if (row.parentSession !== null && !rawByRef.has(row.parentSession)) {
        missingParents.add(row.parentSession);
      }
    }
    if (missingParents.size > 0) {
      for (const chunk of chunkValues([...missingParents], SQL_IN_CHUNK_SIZE)) {
        const parents = db
          .select()
          .from(sessionsTable)
          .where(inArray(sessionsTable.ref, chunk))
          .all();
        for (const p of parents) {
          rawByRef.set(p.ref, p);
          idByRef.set(p.ref, p.id as NiwaSessionId);
        }
      }
    }

    // For keyed `lookup`, also load direct/nested child rows (up to 2 levels) so parent progress trees stay fresh.
    if (!opts.fullSnapshot && rows.length > 0) {
      let frontier = rows.map((r) => r.ref);
      for (let depth = 0; depth < 2 && frontier.length > 0; depth += 1) {
        const nextFrontier: string[] = [];
        for (const chunk of chunkValues(frontier, SQL_IN_CHUNK_SIZE)) {
          const children = db
            .select()
            .from(sessionsTable)
            .where(inArray(sessionsTable.parentSession, chunk))
            .all();
          for (const c of children) {
            if (!rawByRef.has(c.ref)) {
              rawByRef.set(c.ref, c);
              idByRef.set(c.ref, c.id as NiwaSessionId);
              nextFrontier.push(c.ref);
            }
          }
        }
        frontier = nextFrontier;
      }
    }

    const telemetryByRef = loadSessionTelemetry(
      db,
      opts.fullSnapshot ? undefined : [...rawByRef.keys()],
    );

    // Decode every relevant session once and index children by parentSession ref.
    const decodedByRef = new Map<string, ReturnType<typeof decodeSessionRow>>();
    const childrenRefsByParent = new Map<string, string[]>();
    for (const raw of rawByRef.values()) {
      const dec = decodeSessionRow(raw, deps.bootedAt);
      decodedByRef.set(raw.ref, dec);
      if (dec.parentSession !== undefined) {
        let list = childrenRefsByParent.get(dec.parentSession);
        if (list === undefined) {
          list = [];
          childrenRefsByParent.set(dec.parentSession, list);
        }
        list.push(raw.ref);
      }
    }

    const buildNode = (ref: string, depth: number, seen: Set<string>): SessionTelemetryNode | undefined => {
      if (seen.has(ref) || depth > 2) return undefined;
      const dec = decodedByRef.get(ref);
      if (dec === undefined) return undefined;
      seen.add(ref);
      const fact = telemetryByRef.get(ref);
      const turns = Math.max(dec.lastTurn, dec.usage?.turns ?? 0);
      const childRefs = childrenRefsByParent.get(ref);
      const children: SessionTelemetryNode[] = [];
      if (depth < 2 && childRefs !== undefined) {
        for (const cRef of childRefs) {
          const childNode = buildNode(cRef, depth + 1, seen);
          if (childNode !== undefined) children.push(childNode);
        }
      }
      return {
        id: dec.id,
        ref: dec.ref,
        harness: dec.harness,
        ...(dec.model === undefined ? {} : { model: dec.model }),
        ...(dec.run === undefined ? {} : { run: dec.run }),
        ...(dec.parentSession === undefined ? {} : { parentSession: dec.parentSession }),
        state: dec.state,
        rounds: fact?.rounds ?? 0,
        turns,
        toolCalls: fact?.toolCalls ?? 0,
        ...(dec.state === "running" && fact?.activeTool !== undefined ? { activeTool: fact.activeTool } : {}),
        ...(children.length > 0 ? { children } : {}),
      };
    };

    const buildShallowParent = (ref: string): SessionTelemetryNode | undefined => {
      const dec = decodedByRef.get(ref);
      if (dec === undefined) return undefined;
      const fact = telemetryByRef.get(ref);
      return {
        id: dec.id,
        ref: dec.ref,
        harness: dec.harness,
        ...(dec.model === undefined ? {} : { model: dec.model }),
        ...(dec.run === undefined ? {} : { run: dec.run }),
        ...(dec.parentSession === undefined ? {} : { parentSession: dec.parentSession }),
        state: dec.state,
        rounds: fact?.rounds ?? 0,
        turns: Math.max(dec.lastTurn, dec.usage?.turns ?? 0),
        toolCalls: fact?.toolCalls ?? 0,
        ...(dec.state === "running" && fact?.activeTool !== undefined ? { activeTool: fact.activeTool } : {}),
      };
    };

    return rows.map((raw) => {
      const decoded = decodedByRef.get(raw.ref)!;
      const fact = telemetryByRef.get(raw.ref);
      const turns = Math.max(decoded.lastTurn, decoded.usage?.turns ?? 0);
      const parentSessionId =
        decoded.parentSession === undefined ? undefined : idByRef.get(decoded.parentSession);
      const realCwd = decoded.cwd === undefined ? undefined : safeRealpath(decoded.cwd, pathCache);
      const childRefs = childrenRefsByParent.get(raw.ref);
      let treeChildren: SessionTelemetryNode[] | undefined;
      if (childRefs !== undefined && childRefs.length > 0) {
        const seen = new Set<string>([raw.ref]);
        const built: SessionTelemetryNode[] = [];
        for (const cRef of childRefs) {
          const childNode = buildNode(cRef, 1, seen);
          if (childNode !== undefined) built.push(childNode);
        }
        if (built.length > 0) treeChildren = built;
      }
      const parentSummary =
        decoded.parentSession === undefined ? undefined : buildShallowParent(decoded.parentSession);
      return {
        id: decoded.id,
        ref: decoded.ref,
        harness: decoded.harness,
        nativeId: decoded.nativeId,
        state: decoded.state,
        ...(decoded.run === undefined ? {} : { run: decoded.run }),
        ...(decoded.parentSession === undefined ? {} : { parentSession: decoded.parentSession }),
        ...(parentSessionId === undefined ? {} : { parentSessionId }),
        ...(decoded.cwd === undefined ? {} : { cwd: decoded.cwd }),
        ...(realCwd === undefined ? {} : { realCwd }),
        ...(decoded.model === undefined ? {} : { model: decoded.model }),
        ...(decoded.effort === undefined ? {} : { effort: decoded.effort }),
        startedAt: decoded.startedAt,
        ...(decoded.lastActivityAt === undefined ? {} : { lastActivityAt: decoded.lastActivityAt }),
        stateUpdatedAt: decoded.stateUpdatedAt,
        ...(decoded.usage === undefined ? {} : { usage: decoded.usage }),
        ...(decoded.mcpServers === undefined ? {} : { mcpServers: decoded.mcpServers }),
        ...(decoded.endedReason === undefined ? {} : { endedReason: decoded.endedReason }),
        ...(decoded.endedAt === undefined ? {} : { endedAt: decoded.endedAt }),
        rounds: fact?.rounds ?? 0,
        turns,
        toolCalls: fact?.toolCalls ?? 0,
        ...(decoded.state === "running" && fact?.activeTool !== undefined ? { activeTool: fact.activeTool } : {}),
        ...(treeChildren === undefined ? {} : { treeChildren }),
        ...(parentSummary === undefined ? {} : { parentSummary }),
        ...(decoded.background === true ? { background: true } : {}),
      };
    });
  };

  const canViewSession = (
    auth: ReadContext,
    row: {
      readonly id?: string;
      readonly ref: SessionRef;
      readonly harness?: string;
      readonly run?: string;
      readonly parentSession?: SessionRef;
    },
    extraActions: readonly string[] = [],
  ): boolean => {
    if (auth.isOwner) return true;

    const idTarget = row.id ?? row.ref;
    const hasGrant =
      auth.canCall("session.get", idTarget) ||
      auth.canCall("session.get", row.ref) ||
      auth.canCall("session.read", idTarget) ||
      auth.canCall("session.read", row.ref) ||
      auth.canCall("session.list", idTarget) ||
      (row.harness !== undefined && auth.canCall("session.list", row.harness)) ||
      auth.canCall("session.list") ||
      auth.canCall("session.running") ||
      extraActions.some((act) => auth.canCall(act) || auth.canCall(act, idTarget));

    if (!hasGrant) return false;

    if (auth.principal.kind === "run") {
      const callerRun = runIdOfPrincipal(auth.principal.id);
      if (row.run !== undefined) return row.run === callerRun;
      return auth.canCall("session.get", idTarget) || auth.canCall("session.read", idTarget);
    }

    if (auth.principal.kind === "session") {
      const ownRef = deps.sessionOfMark(auth.principal.id);
      if (ownRef === undefined) return false;
      if (row.ref === ownRef || row.parentSession === ownRef) return true;
      return deps.canControlSession(row.ref, auth.caller);
    }

    return true;
  };

  // -------------------------------------------------------------------------
  // 1. `sessions.source` — full SQLite catalog (no 64-item pre-auth cap!)
  // -------------------------------------------------------------------------

  const sessionsSource = defineSource<string, SessionSurfaceRow, SessionSafeRow>({
    id: SESSIONS_SOURCE_ID,
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      const seen = new Set<string>();
      const refToIdInCommit = new Map<string, string>();
      const unresolvedRefs: string[] = [];
      let needsReset = false;

      // First pass: capture any `session.started` ref -> id mappings in this commit batch.
      for (const rec of commit.records) {
        if (rec.type !== SessionStarted.name) continue;
        const data = rec.data as { readonly session?: unknown; readonly id?: unknown } | undefined;
        if (typeof data?.session === "string" && typeof data?.id === "string") {
          refToIdInCommit.set(data.session, data.id);
        }
      }

      for (const rec of commit.records) {
        if (!SESSION_CATALOG_RECORD_TYPES.has(rec.type)) continue;
        const data = rec.data as { readonly session?: unknown; readonly id?: unknown } | undefined;
        if (typeof data?.id === "string" && data.id.startsWith("s-")) {
          if (!seen.has(data.id)) {
            seen.add(data.id);
            keys.push(data.id);
          }
          continue;
        }
        if (typeof data?.session === "string" && data.session.length > 0) {
          if (data.session.startsWith("s-")) {
            if (!seen.has(data.session)) {
              seen.add(data.session);
              keys.push(data.session);
            }
          } else {
            const fromBatch = refToIdInCommit.get(data.session);
            if (fromBatch !== undefined) {
              if (!seen.has(fromBatch)) {
                seen.add(fromBatch);
                keys.push(fromBatch);
              }
            } else {
              unresolvedRefs.push(data.session);
            }
          }
          continue;
        }
        needsReset = true;
      }

      if (!needsReset && unresolvedRefs.length > 0) {
        const db = deps.db();
        if (db === undefined) {
          needsReset = true;
        } else {
          const parentRefsToResolve: string[] = [];
          for (const chunk of chunkValues([...new Set(unresolvedRefs)], SQL_IN_CHUNK_SIZE)) {
            const matched = db
              .select({
                ref: sessionsTable.ref,
                id: sessionsTable.id,
                parentSession: sessionsTable.parentSession,
              })
              .from(sessionsTable)
              .where(inArray(sessionsTable.ref, chunk))
              .all();
            for (const m of matched) {
              if (!seen.has(m.id)) {
                seen.add(m.id);
                keys.push(m.id);
              }
              if (m.parentSession !== null) parentRefsToResolve.push(m.parentSession);
            }
          }
          if (parentRefsToResolve.length > 0) {
            for (const chunk of chunkValues([...new Set(parentRefsToResolve)], SQL_IN_CHUNK_SIZE)) {
              const parents = db
                .select({ id: sessionsTable.id })
                .from(sessionsTable)
                .where(inArray(sessionsTable.ref, chunk))
                .all();
              for (const p of parents) {
                if (!seen.has(p.id)) {
                  seen.add(p.id);
                  keys.push(p.id);
                }
              }
            }
          }
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    snapshot(_partition, at) {
      const db = deps.db();
      if (db === undefined) {
        return { rows: [], rev: `sess:${String(at.seq)}:0`, observedAt: at.at };
      }
      // Read ALL rows without any pre-auth limit (10,000+ sessions supported!).
      const rawRows = db.select().from(sessionsTable).all();
      const rows = decodeSessionsBatch(rawRows, db, { fullSnapshot: true });
      return {
        rows,
        rev: `sess:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      const db = deps.db();
      if (db === undefined || keys.length === 0) {
        return { rows: [], rev: `sess:${String(at.seq)}`, observedAt: at.at };
      }
      const idKeys: string[] = [];
      const refKeys: string[] = [];
      for (const k of keys) {
        if (k.includes(" ")) refKeys.push(k);
        else idKeys.push(k);
      }
      const fetched: SessionRow[] = [];
      const seenRef = new Set<string>();
      for (const chunk of chunkValues(idKeys, SQL_IN_CHUNK_SIZE)) {
        for (const r of db.select().from(sessionsTable).where(inArray(sessionsTable.id, chunk)).all()) {
          if (!seenRef.has(r.ref)) {
            seenRef.add(r.ref);
            fetched.push(r);
          }
        }
      }
      for (const chunk of chunkValues(refKeys, SQL_IN_CHUNK_SIZE)) {
        for (const r of db.select().from(sessionsTable).where(inArray(sessionsTable.ref, chunk)).all()) {
          if (!seenRef.has(r.ref)) {
            seenRef.add(r.ref);
            fetched.push(r);
          }
        }
      }
      const rows = decodeSessionsBatch(fetched, db);
      return { rows, rev: `sess:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: SessionSurfaceRow): SessionSafeRow | null {
      if (!canViewSession(auth, row)) return null;
      const redactForPublic = auth.audience === "publicLine";
      const redactForModel = auth.audience === "model" && !auth.isOwner;
      const redacted = redactForPublic || redactForModel;

      const safeMcp =
        row.mcpServers === undefined
          ? undefined
          : redacted
            ? row.mcpServers.map((m) => ({
                server: m.server,
                status: m.status,
              }))
            : row.mcpServers;

      const sanitizeToolForAudience = (tool: string | undefined): string | undefined => {
        if (tool === undefined || redactForPublic) return undefined;
        return auth.audience === "model" ? sanitizeToolLabelForModel(tool) : tool;
      };

      const filterTelemetryNode = (node: SessionTelemetryNode): SessionTelemetryNode | null => {
        if (!canViewSession(auth, node)) return null;
        const safeChildren =
          node.children === undefined
            ? undefined
            : node.children
                .map(filterTelemetryNode)
                .filter((c): c is SessionTelemetryNode => c !== null);
        const safeTool = sanitizeToolForAudience(node.activeTool);
        return {
          id: node.id,
          ref: node.ref,
          harness: node.harness,
          ...(node.model === undefined ? {} : { model: node.model }),
          ...(node.run === undefined ? {} : { run: node.run }),
          ...(node.parentSession === undefined ? {} : { parentSession: node.parentSession }),
          state: node.state,
          rounds: node.rounds,
          turns: node.turns,
          toolCalls: node.toolCalls,
          ...(safeTool === undefined ? {} : { activeTool: safeTool }),
          ...(safeChildren !== undefined && safeChildren.length > 0 ? { children: safeChildren } : {}),
        };
      };

      const safeChildren =
        row.treeChildren === undefined
          ? undefined
          : row.treeChildren
              .map(filterTelemetryNode)
              .filter((c): c is SessionTelemetryNode => c !== null);
      const safeParent =
        row.parentSummary === undefined ? undefined : filterTelemetryNode(row.parentSummary) ?? undefined;
      const safeActiveTool = sanitizeToolForAudience(row.activeTool);

      return {
        id: row.id,
        ref: row.ref,
        harness: row.harness,
        state: row.state,
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(row.parentSession === undefined ? {} : { parentSession: row.parentSession }),
        ...(row.parentSessionId === undefined ? {} : { parentSessionId: row.parentSessionId }),
        ...(!redactForPublic && row.cwd !== undefined ? { cwd: row.cwd } : {}),
        ...(row.realCwd === undefined ? {} : { realCwd: row.realCwd }),
        ...(row.model === undefined ? {} : { model: row.model }),
        ...(row.effort === undefined ? {} : { effort: row.effort }),
        startedAt: row.startedAt,
        ...(row.lastActivityAt === undefined ? {} : { lastActivityAt: row.lastActivityAt }),
        ...(row.usage === undefined ? {} : { usage: row.usage }),
        ...(safeMcp === undefined ? {} : { mcpServers: safeMcp }),
        rounds: row.rounds,
        turns: row.turns,
        toolCalls: row.toolCalls,
        ...(safeActiveTool === undefined ? {} : { activeTool: safeActiveTool }),
        ...(safeChildren !== undefined && safeChildren.length > 0 ? { treeChildren: safeChildren } : {}),
        ...(safeParent === undefined ? {} : { parentSummary: safeParent }),
        ...(row.background === true ? { background: true } : {}),
        redacted,
      };
    },
    inScope(scope: ResolvedScope, row: SessionSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "session" && scope.session !== undefined) {
        return (
          row.id === scope.session ||
          row.ref === scope.session ||
          row.parentSessionId === scope.session ||
          row.parentSession === scope.session
        );
      }
      if (scope.kind === "run" && scope.run !== undefined) {
        return row.run === scope.run;
      }
      return matchesProjectOrCwdScope(scope, row.realCwd);
    },
  });

  // -------------------------------------------------------------------------
  // 2. `sessions.questions.source` — in-memory PendingTurnAsks (ZERO journal writes!)
  // -------------------------------------------------------------------------

  const enrichAsks = (asks: readonly PendingAskSummary[]): SessionQuestionSurfaceRow[] => {
    if (asks.length === 0) return [];
    const db = deps.db();
    const sessionMeta = new Map<
      string,
      { id: NiwaSessionId; harness: string; run?: string; parentSession?: SessionRef; cwd?: string; realCwd?: string }
    >();
    if (db !== undefined) {
      const pathCache = new Map<string, string>();
      const refs = [...new Set(asks.map((a) => a.session))];
      for (const chunk of chunkValues(refs, SQL_IN_CHUNK_SIZE)) {
        const rows = db
          .select({
            ref: sessionsTable.ref,
            id: sessionsTable.id,
            harness: sessionsTable.harness,
            run: sessionsTable.run,
            parentSession: sessionsTable.parentSession,
            cwd: sessionsTable.cwd,
          })
          .from(sessionsTable)
          .where(inArray(sessionsTable.ref, chunk))
          .all();
        for (const r of rows) {
          sessionMeta.set(r.ref, {
            id: r.id as NiwaSessionId,
            harness: r.harness,
            ...(r.run === null ? {} : { run: r.run }),
            ...(r.parentSession === null ? {} : { parentSession: r.parentSession as SessionRef }),
            ...(r.cwd === null ? {} : { cwd: r.cwd, realCwd: safeRealpath(r.cwd, pathCache) }),
          });
        }
      }
    }

    return asks.map((ask) => {
      const meta = sessionMeta.get(ask.session);
      return {
        id: ask.id,
        session: ask.session,
        ...(meta?.id === undefined ? {} : { sessionId: meta.id }),
        ...(meta?.harness === undefined ? {} : { harness: meta.harness }),
        ...(meta?.run === undefined ? {} : { run: meta.run }),
        ...(meta?.parentSession === undefined ? {} : { parentSession: meta.parentSession }),
        ...(meta?.cwd === undefined ? {} : { cwd: meta.cwd }),
        ...(meta?.realCwd === undefined ? {} : { realCwd: meta.realCwd }),
        registeredAt: ask.registeredAt,
        delivered: ask.delivered,
        ...(ask.turn === undefined ? {} : { turn: ask.turn }),
      };
    });
  };

  const questionsSource = defineSource<string, SessionQuestionSurfaceRow, SessionQuestionSafeRow>({
    id: SESSIONS_QUESTIONS_SOURCE_ID,
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      for (const rec of commit.records) {
        if (rec.type === SessionAskStarted.name) {
          const op = (rec.data as { readonly operation?: unknown } | undefined)?.operation;
          if (typeof op === "string" && op.length > 0 && !keys.includes(op)) keys.push(op);
        }
      }
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    listen(emit) {
      return deps.pendingAsks.onChange((changedIds, generation) => {
        if (changedIds.length > 0) {
          emit({ kind: "keys", keys: changedIds }, generation);
        }
      });
    },
    generation() {
      return deps.pendingAsks.generation();
    },
    snapshot(_partition, at) {
      const rows = enrichAsks(deps.pendingAsks.listAll());
      return {
        rows,
        rev: `ask:${String(deps.pendingAsks.generation())}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      const found: PendingAskSummary[] = [];
      for (const key of keys) {
        const item = deps.pendingAsks.get(key);
        if (item !== undefined) found.push(item);
      }
      const rows = enrichAsks(found);
      return {
        rows,
        rev: `ask:${String(deps.pendingAsks.generation())}`,
        observedAt: at.at,
      };
    },
    visible(auth: ReadContext, row: SessionQuestionSurfaceRow): SessionQuestionSafeRow | null {
      const allowed = canViewSession(
        auth,
        {
          ...(row.sessionId === undefined ? {} : { id: row.sessionId }),
          ref: row.session,
          ...(row.harness === undefined ? {} : { harness: row.harness }),
          ...(row.run === undefined ? {} : { run: row.run }),
          ...(row.parentSession === undefined ? {} : { parentSession: row.parentSession }),
        },
        ["session.open-questions", SUBMIT_ANSWER_ACTION],
      );
      if (!allowed) return null;
      const redacted = auth.audience === "publicLine" || (auth.audience === "model" && !auth.isOwner);
      return {
        id: row.id,
        session: row.session,
        ...(row.sessionId === undefined ? {} : { sessionId: row.sessionId }),
        ...(row.harness === undefined ? {} : { harness: row.harness }),
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(row.realCwd === undefined ? {} : { realCwd: row.realCwd }),
        registeredAt: row.registeredAt,
        delivered: row.delivered,
        ...(row.turn === undefined ? {} : { turn: row.turn }),
        redacted,
      };
    },
    inScope(scope: ResolvedScope, row: SessionQuestionSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "session" && scope.session !== undefined) {
        return row.sessionId === scope.session || row.session === scope.session;
      }
      if (scope.kind === "run" && scope.run !== undefined) {
        return row.run === scope.run;
      }
      return matchesProjectOrCwdScope(scope, row.realCwd);
    },
  });

  // -------------------------------------------------------------------------
  // 3. `pools.scopes.source` — PoolViews + OperationsLedger in-memory listen()
  // -------------------------------------------------------------------------

  const flattenPoolItems = (items: readonly PoolListItem[]): PoolScopeSurfaceRow[] => {
    const out: PoolScopeSurfaceRow[] = [];
    for (const pool of items) {
      out.push({
        scope: pool.scope,
        id: pool.id,
        pool: pool.id,
        kind: "pool",
        generation: pool.generation,
        // Preserve exact distinction: finite cap (number > 0), zero cap (0), unbounded (null)!
        limit: pool.cap === undefined ? null : pool.cap,
        active: pool.active,
        queued: pool.queued,
        eligible: pool.eligible,
        blocked: pool.blocked,
        gate: pool.gate,
        ...(pool.untilMs === undefined ? {} : { untilMs: pool.untilMs }),
        ...(pool.source === undefined ? {} : { source: pool.source }),
        ...(pool.observation === undefined ? {} : { observation: pool.observation }),
      });

      for (const lane of pool.lanes) {
        out.push({
          scope: lane.scope,
          id: `${pool.id}/${lane.id}`,
          pool: pool.id,
          lane: lane.id,
          kind: "lane",
          generation: lane.generation,
          limit: lane.cap === undefined ? null : lane.cap,
          active: lane.active,
          queued: lane.queued,
          eligible: lane.eligible,
          blocked: lane.blocked,
          gate: lane.gate,
          ...(lane.untilMs === undefined ? {} : { untilMs: lane.untilMs }),
          ...(lane.source === undefined ? {} : { source: lane.source }),
          ...(lane.observation === undefined ? {} : { observation: lane.observation }),
        });
      }

      for (const prot of pool.protections ?? []) {
        out.push({
          scope: prot.scope,
          id: `${pool.id}:${prot.kind}:${prot.family}`,
          pool: pool.id,
          kind: "protection",
          protectionKind: prot.kind,
          family: prot.family,
          affectedSessions: prot.affectedSessions,
          generation: prot.generation,
          limit: null,
          active: 0,
          queued: 0,
          eligible: 0,
          blocked: 0,
          gate: prot.gate,
          ...(prot.untilMs === undefined ? {} : { untilMs: prot.untilMs }),
        });
      }
    }
    return out;
  };

  const poolScopesSource = defineSource<string, PoolScopeSurfaceRow, PoolScopeSafeRow>({
    id: POOLS_SCOPES_SOURCE_ID,
    warmPartitions: ["default"],
    key: (row) => row.scope,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;
      for (const rec of commit.records) {
        if (!POOL_SCOPE_RECORD_TYPES.has(rec.type)) continue;
        const data = rec.data as { readonly scope?: unknown; readonly scopeIds?: unknown } | undefined;
        let matched = false;
        if (typeof data?.scope === "string" && data.scope.length > 0) {
          if (!keys.includes(data.scope)) keys.push(data.scope);
          matched = true;
        }
        if (Array.isArray(data?.scopeIds)) {
          for (const s of data.scopeIds) {
            if (typeof s === "string" && s.length > 0 && !keys.includes(s)) {
              keys.push(s);
              matched = true;
            }
          }
        }
        if (!matched) needsReset = true;
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    listen(emit) {
      return deps.ledger.onChange((event) => {
        if (event.reset) {
          emit({ kind: "reset", partition: "default" }, event.generation);
        } else if (event.scopes.length > 0) {
          emit({ kind: "keys", keys: event.scopes }, event.generation);
        }
      });
    },
    generation() {
      return deps.ledger.generation();
    },
    snapshot(_partition, at) {
      const { asOf, rev, items } = deps.poolViews.listAllPoolItems();
      const rows = flattenPoolItems(items);
      return {
        rows,
        rev: `pools:${String(rev)}:g${String(deps.ledger.generation())}:${String(rows.length)}`,
        observedAt: Math.max(asOf, at.at),
      };
    },
    lookup(keys, at) {
      if (keys.length === 0) {
        return { rows: [], rev: `pools:g${String(deps.ledger.generation())}`, observedAt: at.at };
      }
      const wanted = new Set(keys);
      const { asOf, rev, items } = deps.poolViews.listAllPoolItems();
      const rows = flattenPoolItems(items).filter((row) => wanted.has(row.scope));
      return {
        rows,
        rev: `pools:${String(rev)}:g${String(deps.ledger.generation())}`,
        observedAt: Math.max(asOf, at.at),
      };
    },
    visible(auth: ReadContext, row: PoolScopeSurfaceRow): PoolScopeSafeRow | null {
      const allowed =
        auth.isOwner ||
        auth.canCall("session.pool.list") ||
        auth.canCall("session.pool.summary") ||
        auth.canCall("session.pool.resolve");
      if (!allowed) return null;
      const redacted = auth.audience === "publicLine";
      return {
        ...row,
        ...(redacted ? { source: undefined, observation: undefined } : {}),
        redacted,
      };
    },
    nextChangeAt(row, now) {
      if (row.gate === "gated" && row.untilMs !== undefined && row.untilMs > now) {
        return row.untilMs;
      }
      return undefined;
    },
  });

  // -------------------------------------------------------------------------
  // 4. `pools.operations.source` (`poolRows`) — per-row viewer auth + decisionKey
  // -------------------------------------------------------------------------

  const toOpSurfaceRow = (snap: PoolOperationSnapshot): PoolOperationSurfaceRow => ({
    ...snap,
    id: snap.operation,
    ...(snap.state === "uncertain" ? { decisionKey: operationDecisionKey(snap.operation) } : {}),
  });

  const poolOperationsSource = defineSource<string, PoolOperationSurfaceRow, PoolOperationSafeRow>({
    id: POOLS_OPERATIONS_SOURCE_ID,
    warmPartitions: ["default"],
    key: (row) => row.id,
    affected(commit: Commit): readonly Change<string>[] {
      const keys: string[] = [];
      let needsReset = false;
      for (const rec of commit.records) {
        if (rec.type === SessionPoolChanged.name || rec.type === SessionPoolControlled.name) {
          needsReset = true;
          continue;
        }
        if (!POOL_OPERATION_RECORD_TYPES.has(rec.type)) continue;
        const op = (rec.data as { readonly op?: unknown } | undefined)?.op;
        if (typeof op === "string" && op.length > 0) {
          if (!keys.includes(op)) keys.push(op);
        } else {
          needsReset = true;
        }
      }
      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.length > 0 ? [{ kind: "keys", keys }] : [];
    },
    listen(emit) {
      return deps.ledger.onChange((event) => {
        if (event.reset) {
          emit({ kind: "reset", partition: "default" }, event.generation);
        } else if (event.ops.length > 0) {
          emit({ kind: "keys", keys: event.ops }, event.generation);
        }
      });
    },
    generation() {
      return deps.ledger.generation();
    },
    snapshot(_partition, at) {
      const { asOf, rev, rows } = deps.poolViews.listOperationSnapshots({ includeFailed: true });
      const mapped = rows.map(toOpSurfaceRow);
      return {
        rows: mapped,
        rev: `ops:${String(rev)}:g${String(deps.ledger.generation())}:${String(mapped.length)}`,
        observedAt: Math.max(asOf, at.at),
      };
    },
    lookup(keys, at) {
      if (keys.length === 0) {
        return { rows: [], rev: `ops:g${String(deps.ledger.generation())}`, observedAt: at.at };
      }
      const { asOf, rev, rows } = deps.poolViews.listOperationSnapshots({
        opIds: keys,
        includeFailed: true,
      });
      return {
        rows: rows.map(toOpSurfaceRow),
        rev: `ops:${String(rev)}:g${String(deps.ledger.generation())}`,
        observedAt: Math.max(asOf, at.at),
      };
    },
    visible(auth: ReadContext, row: PoolOperationSurfaceRow): PoolOperationSafeRow | null {
      let safeSession: string | undefined = row.session;
      let safeRun: string | undefined = row.run;
      let canResolve = false;

      if (auth.isOwner) {
        canResolve = row.state === "uncertain";
      } else {
        const hasOpGrant =
          auth.canCall("session.pool.operations") ||
          auth.canCall("session.operation.get", row.operation) ||
          auth.canCall("session.operation.get") ||
          auth.canCall("session.operation.inspect", row.operation) ||
          auth.canCall("session.operation.inspect");
        if (!hasOpGrant) return null;

        const actor = deps.actorOf(auth.caller);
        const callerRun = deps.callerRunOf(auth.caller);
        const ownsOp = row.actor === actor || (callerRun !== undefined && row.rawRun === callerRun);
        const controlsSession =
          row.rawSession !== undefined && deps.canControlSession(row.rawSession, auth.caller);
        const targetedGrant =
          auth.canCall("session.operation.get", row.operation) && !auth.canCall("session.operation.get");

        if (!ownsOp && !controlsSession && !targetedGrant) return null;

        safeSession = controlsSession ? row.session : undefined;
        safeRun = callerRun !== undefined && callerRun === row.rawRun ? row.run : undefined;
        canResolve = false;
      }

      const redacted = auth.audience === "publicLine" || (auth.audience === "model" && !auth.isOwner);
      return {
        id: row.id,
        operation: row.operation,
        revision: row.revision,
        originKind: row.originKind,
        ...(!redacted && row.originLabel !== undefined ? { originLabel: row.originLabel } : {}),
        ...(safeSession === undefined ? {} : { session: safeSession }),
        ...(safeRun === undefined ? {} : { run: safeRun }),
        pool: row.pool,
        ...(row.lane === undefined ? {} : { lane: row.lane }),
        state: row.state,
        ...(row.ticket === undefined ? {} : { ticket: row.ticket }),
        ...(!redacted && row.blockedBy !== undefined ? { blockedBy: row.blockedBy } : {}),
        attempt: row.attempt,
        ...(row.retryOrdinal === undefined ? {} : { retryOrdinal: row.retryOrdinal }),
        ...(row.failureKind === undefined ? {} : { failureKind: row.failureKind }),
        ...(!redacted && row.safeCode !== undefined ? { safeCode: row.safeCode } : {}),
        ...(row.delivery === undefined ? {} : { delivery: row.delivery }),
        ...(row.localDue === undefined ? {} : { localDue: row.localDue }),
        ...(row.effectiveDue === undefined ? {} : { effectiveDue: row.effectiveDue }),
        since: row.since,
        canResolve,
        ...(row.decisionKey === undefined ? {} : { decisionKey: row.decisionKey }),
        redacted,
      };
    },
    inScope(scope: ResolvedScope, row: PoolOperationSafeRow): boolean {
      if (scope.kind === "empty") return false;
      if (scope.kind === "run" && scope.run !== undefined) {
        return row.run === scope.run;
      }
      if (scope.kind === "session" && scope.session !== undefined) {
        return row.session === scope.session;
      }
      return true;
    },
    nextChangeAt(row, now) {
      if (row.effectiveDue !== undefined && row.effectiveDue > now) {
        return row.effectiveDue;
      }
      return undefined;
    },
  });

  // -------------------------------------------------------------------------
  // All 8 Glance Slices (§2.4 / §3.1 / §3.2)
  // -------------------------------------------------------------------------

  const runningSlice = defineSlice<SessionSafeRow>({
    id: "sessions.running",
    source: sessionsSource,
    title: "Активные сессии",
    more: target.screen("sessions.list"),
    scopeMode: "any",
    select: (row) => row.state === "running",
    project(row, ctx): Item {
      const label = row.model ? `${row.harness} · ${row.model}` : row.harness;
      const cwdName = !row.redacted && row.cwd ? basename(row.cwd) : undefined;
      const subtitle = row.redacted ? undefined : [row.id, cwdName].filter(Boolean).join(" · ") || undefined;
      const measures: Measure[] = [
        { kind: "phase", name: label },
        { kind: "time", at: row.lastActivityAt ?? row.startedAt, meaning: "since" },
      ];
      const progress = buildSessionProgress(selfTelemetryNode(row), ctx.auth.audience, row.redacted);
      return {
        id: `session/${row.id}`,
        subject: { kind: "session", id: row.id },
        severity: "info",
        short: row.harness,
        title: row.redacted ? `Сессия ${row.id}` : label,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: row.background === true ? "system" : "agent",
        measures,
        progress,
        open: target.entity("session", row.id),
        commands: ["session.send", "session.interrupt", "session.end"],
        session: row.id,
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(ctx.scope.kind === "project" && ctx.scope.root !== undefined ? { root: ctx.scope.root } : {}),
        sortAt: row.lastActivityAt ?? row.startedAt,
      };
    },
  });

  const questionsSlice = defineSlice<SessionQuestionSafeRow>({
    id: "sessions.questions",
    source: questionsSource,
    title: "Вопросы сессий",
    more: target.screen("sessions.list"),
    scopeMode: "any",
    globalUrgent: true,
    project(row, ctx): Item {
      const targetId = row.sessionId ?? row.session;
      const subtitle = row.redacted
        ? undefined
        : [row.harness, row.turn !== undefined ? `ход ${String(row.turn)}` : undefined]
            .filter(Boolean)
            .join(" · ") || undefined;
      return {
        id: `session-question/${row.id}`,
        subject: { kind: "session", id: targetId },
        decisionKey: questionDecisionKey(row.id),
        severity: row.delivered ? "urgent" : "act",
        short: "Вопрос сессии",
        title: row.redacted ? "Ожидает структурированного ответа" : `Ожидает ответа · ${targetId}`,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "agent",
        measures: [{ kind: "time", at: row.registeredAt, meaning: "since" }],
        open: target.entity("session", targetId),
        commands: [SUBMIT_ANSWER_ACTION],
        ...(row.sessionId === undefined ? {} : { session: row.sessionId }),
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(ctx.scope.kind === "project" && ctx.scope.root !== undefined ? { root: ctx.scope.root } : {}),
        sortAt: row.registeredAt,
      };
    },
  });

  const treeSlice = defineSlice<SessionSafeRow>({
    id: "sessions.tree",
    source: sessionsSource,
    title: "Дерево сессий",
    more: target.screen("sessions.list"),
    scopeMode: "any",
    select: (row) => row.parentSession !== undefined && row.state !== "ended",
    project(row, ctx): Item {
      const parentLabel = row.parentSessionId ?? row.parentSession ?? "parent";
      const stateName = row.state === "running" ? "работает" : row.state === "idle" ? "ожидает" : row.state;
      const subtitle = row.redacted
        ? undefined
        : [row.harness, row.model, stateName].filter(Boolean).join(" · ") || undefined;
      const selfNode = selfTelemetryNode(row);
      const treeRoot: SessionTelemetryNode =
        row.parentSummary !== undefined
          ? { ...row.parentSummary, children: [selfNode] }
          : selfNode;
      const progress = buildSessionProgress(treeRoot, ctx.auth.audience, row.redacted);
      return {
        id: `session-tree/${row.id}`,
        subject: { kind: "session", id: row.id },
        severity: row.state === "running" ? "info" : "quiet",
        short: "Подсессия",
        title: row.redacted ? `Дочерняя сессия ${row.id}` : `${parentLabel} → ${row.id}`,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: row.background === true ? "system" : "agent",
        measures: [
          { kind: "phase", name: stateName },
          { kind: "time", at: row.lastActivityAt ?? row.startedAt, meaning: "since" },
        ],
        progress,
        open: target.entity("session", row.id),
        commands: ["session.interrupt", "session.end"],
        session: row.id,
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(ctx.scope.kind === "project" && ctx.scope.root !== undefined ? { root: ctx.scope.root } : {}),
        sortAt: row.lastActivityAt ?? row.startedAt,
      };
    },
  });

  const mcpSlice = defineSlice<SessionSafeRow>({
    id: "sessions.mcp",
    source: sessionsSource,
    title: "MCP в сессиях",
    more: target.screen("sessions.list"),
    scopeMode: "any",
    select: (row) =>
      row.state !== "ended" &&
      (row.mcpServers?.some((m) => m.status === "failed" || m.status === "needs-auth") ?? false),
    project(row, ctx): Item | null {
      const all = row.mcpServers ?? [];
      const broken = all.filter((m) => m.status === "failed" || m.status === "needs-auth");
      if (broken.length === 0) return null;
      const needsAuth = broken.some((m) => m.status === "needs-auth");
      const subtitle = row.redacted
        ? undefined
        : broken.map((m) => `${m.server} (${m.status})`).join(" · ");
      return {
        id: `session-mcp/${row.id}`,
        subject: { kind: "session", id: row.id },
        severity: needsAuth ? "act" : "notice",
        short: needsAuth ? "MCP: авторизация" : "Сбой MCP",
        title: row.redacted
          ? `MCP: ${String(broken.length)} сбоев`
          : `MCP в ${row.id}: ${broken.map((m) => m.server).join(", ")}`,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures: [{ kind: "count", value: broken.length, total: all.length, label: "MCP" }],
        open: target.entity("session", row.id),
        commands: [],
        session: row.id,
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(ctx.scope.kind === "project" && ctx.scope.root !== undefined ? { root: ctx.scope.root } : {}),
        sortAt: row.lastActivityAt ?? row.startedAt,
      };
    },
  });

  const spendSlice = defineSlice<SessionSafeRow>({
    id: "sessions.spend",
    source: sessionsSource,
    title: "Расход сессий",
    more: target.screen("sessions.list"),
    scopeMode: "any",
    select: (row) => row.usage?.costUsd !== undefined && row.usage.costUsd > 0,
    project(row, ctx): Item | null {
      const costUsd = row.usage?.costUsd;
      if (costUsd === undefined || costUsd <= 0) return null;
      const amount = formatUsdAmount(costUsd);
      const subtitle = row.redacted
        ? undefined
        : `Ходов: ${String(row.usage!.turns)} · Токенов: ${String(row.usage!.total)}`;
      return {
        id: `session-spend/${row.id}`,
        subject: { kind: "session", id: row.id },
        severity: "info",
        short: `$${amount}`,
        title: row.redacted
          ? `Расход ${row.id}`
          : `${row.harness}${row.model ? ` · ${row.model}` : ""} · ${row.id}`,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures: [{ kind: "money", currency: "USD", amount }],
        open: target.entity("session", row.id),
        commands: [],
        session: row.id,
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(ctx.scope.kind === "project" && ctx.scope.root !== undefined ? { root: ctx.scope.root } : {}),
        sortAt: row.lastActivityAt ?? row.startedAt,
      };
    },
  });

  const poolsCapacitySlice = defineSlice<PoolScopeSafeRow>({
    id: "pools.capacity",
    source: poolScopesSource,
    title: "Ёмкость пулов",
    more: target.screen("sessions.pools"),
    scopeMode: "global",
    select: (row) => row.kind !== "protection",
    project(row): Item {
      const label = row.lane ? `${row.pool} / ${row.lane}` : row.pool;
      const measures: Measure[] = [
        { kind: "capacity", used: row.active, limit: row.limit, unit: "slots" },
      ];
      if (row.queued > 0) {
        measures.push({ kind: "count", value: row.queued, label: "очередь" });
      }
      const severity =
        row.limit === 0
          ? "notice"
          : row.limit !== null && row.active >= row.limit && row.queued > 0
            ? "notice"
            : row.active > 0 || row.queued > 0
              ? "info"
              : "quiet";
      const short =
        row.limit === null
          ? `${label}: ${String(row.active)} (∞)`
          : `${label}: ${String(row.active)}/${String(row.limit)}`;
      const subtitle =
        row.queued > 0
          ? `В очереди: ${String(row.queued)}`
          : row.limit === null
            ? "Без лимита"
            : row.limit === 0
              ? "Лимит слотов: 0"
              : undefined;
      return {
        id: `pool-cap/${row.scope}`,
        subject: { kind: "pool", id: row.scope },
        severity,
        short,
        title: label,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        open: target.screen("sessions.pools"),
        commands: [],
      };
    },
  });

  const poolsCoolingSlice = defineSlice<PoolScopeSafeRow>({
    id: "pools.cooling",
    source: poolScopesSource,
    title: "Охлаждение пулов",
    more: target.screen("sessions.pools"),
    scopeMode: "global",
    select: (row) => row.gate !== "open",
    project(row, ctx): Item {
      const label =
        row.kind === "protection"
          ? `${row.pool} (${row.family ?? row.protectionKind ?? "защита"})`
          : row.lane
            ? `${row.pool} / ${row.lane}`
            : row.pool;
      const isCooling = row.gate === "gated" && row.untilMs !== undefined && row.untilMs > ctx.now;
      const measures: Measure[] = [];
      if (isCooling) {
        measures.push({ kind: "time", at: row.untilMs!, meaning: "cooldown" });
      }
      if (row.queued > 0) {
        measures.push({ kind: "count", value: row.queued, label: "очередь" });
      }
      const severity = row.gate === "held" ? "act" : isCooling ? "notice" : "info";
      const short = row.gate === "held" ? "Удержание" : isCooling ? "Охлаждение" : "Проба";
      const title =
        row.gate === "held"
          ? `${label} · удержание`
          : isCooling
            ? `${label} · пауза`
            : `${label} · готов к пробе`;
      const subtitle = !row.redacted && row.source ? `Источник: ${row.source}` : undefined;
      return {
        id: `pool-cool/${row.scope}`,
        subject: { kind: "pool", id: row.scope },
        severity,
        short,
        title,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "external",
        measures,
        open: target.screen("sessions.pools"),
        commands: row.gate === "held" ? ["session.pool.release"] : ["session.pool.probe"],
        ...(isCooling ? { nextChangeAt: row.untilMs } : {}),
      };
    },
  });

  const poolsOperationsSlice = defineSlice<PoolOperationSafeRow>({
    id: "pools.operations",
    source: poolOperationsSource,
    title: "Операции пулов",
    more: target.screen("sessions.operations"),
    scopeMode: "any",
    globalUrgent: true,
    project(row, ctx): Item {
      const isUncertain = row.state === "uncertain";
      const isFailed = row.state === "failed" || row.state === "expired";
      const severity = isUncertain
        ? "urgent"
        : isFailed || row.state === "retry_due"
          ? "notice"
          : "info";

      const measures: Measure[] = [];
      if (row.effectiveDue !== undefined && row.effectiveDue > ctx.now) {
        measures.push({ kind: "time", at: row.effectiveDue, meaning: "due" });
      } else {
        measures.push({ kind: "time", at: row.since, meaning: "since" });
      }
      if (row.attempt > 0) {
        measures.push({ kind: "count", value: row.attempt, label: "попытка" });
      }

      const routeLabel = row.lane ? `${row.pool} / ${row.lane}` : row.pool;
      const subtitle = row.redacted
        ? undefined
        : [
            row.failureKind,
            row.safeCode,
            row.blockedBy ? `ожидание ${row.blockedBy}` : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined;

      return {
        id: `operation/${row.id}`,
        subject: { kind: "operation", id: row.id },
        ...(isUncertain ? { decisionKey: operationDecisionKey(row.id) } : {}),
        severity,
        short: isUncertain
          ? "Сверить исход"
          : isFailed
            ? "Сбой операции"
            : row.state === "retry_due"
              ? "Повтор"
              : row.state === "queued"
                ? "В очереди"
                : "Операция",
        title: isUncertain ? `Сверить операцию ${row.id}` : `${routeLabel} · ${row.id}`,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        open: target.screen("sessions.operations", { id: row.id }),
        commands: isUncertain
          ? ["session.operation.resolve"]
          : isFailed
            ? []
            : ["session.operation.cancel"],
        ...(row.session === undefined ? {} : { session: row.session }),
        ...(row.run === undefined ? {} : { run: row.run }),
        ...(row.effectiveDue !== undefined && row.effectiveDue > ctx.now
          ? { nextChangeAt: row.effectiveDue }
          : {}),
        sortAt: row.since,
      };
    },
  });

  const slices: readonly SliceSpec<any>[] = [
    runningSlice,
    questionsSlice,
    treeSlice,
    mcpSlice,
    spendSlice,
    poolsCapacitySlice,
    poolsCoolingSlice,
    poolsOperationsSlice,
  ];

  return {
    sources: {
      sessions: sessionsSource,
      questions: questionsSource,
      poolScopes: poolScopesSource,
      poolOperations: poolOperationsSource,
    },
    allSources: [sessionsSource, questionsSource, poolScopesSource, poolOperationsSource],
    slices,
    uiModule: sessionsUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/sessions` (all 5 trusted screens). */
export function sessionsUiModule(): UiModule {
  return defineUiModule({
    id: "sessions",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "sessions.list",
        title: "Сессии",
        params: z.object({
          source: z.enum(["managed", "all"]).optional(),
          state: SessionStateSchema.optional(),
          harness: z.string().optional(),
          cursor: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["session.start"],
        description: "Список активных и прошлых сессий агентов",
      },
      {
        id: "sessions.session",
        title: "Сессия",
        owns: "session",
        params: z.object({ id: z.string().min(1) }),
        layouts: ["full", "pane", "card"],
        commands: ["session.send", "session.resume", "session.interrupt", "session.compact", "session.end"],
        description: "Транскрипт сессии, управление ходом, MCP и расход",
      },
      {
        id: "sessions.pools",
        title: "Подписки и повторы",
        params: z.object({
          pool: z.string().optional(),
          tab: PoolOperationsTabSchema.optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["session.pool.probe", "session.pool.release", "session.operation.resolve"],
        description: "Подписки, линии моделей, квоты, паузы и очередь операций",
      },
      {
        id: "sessions.operations",
        title: "Операции",
        owns: "operation",
        params: z.object({
          id: z.string().optional(),
          tab: PoolOperationsTabSchema.optional(),
          pool: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["session.operation.resolve", "session.operation.cancel"],
        description: "Состояние, очередь, повторы и сверка неопределённых операций",
      },
      {
        id: "sessions.new",
        title: "Новая сессия",
        params: z.object({
          harness: z.string().optional(),
          model: z.string().optional(),
          cwd: z.string().optional(),
          prompt: z.string().optional(),
        }),
        layouts: ["full", "pane"],
        commands: ["session.start"],
        description: "Запуск новой сессии с проверкой готовности пула",
      },
    ],
  });
}
