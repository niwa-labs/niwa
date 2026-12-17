/**
 * Complete `@niwa-labs/surface` runtime engine (§2.2–§2.5):
 * - Validates and serves offered `SURFACE_SOURCE`, `GLANCE_SLICE`, `UI_MODULE`
 * - Runs `SourceManager` with subscribe-before-snapshot, keyed invalidation, 50ms coalescing
 * - Enforces auth & scope BEFORE counting, `decisionKey`-only deduplication, deterministic ranking
 * - Bounded derived cache (128 variants/subject, 16 MiB LRU, 60s idle, <=30s validUntil)
 * - Immediate cache purge + scoped `live` revocation frames on policy changes
 * - Registers `surface.read` (with host `snapshotRead: true`!), `surface.resolve`, `surface.catalog`, `surface.explain`
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  action,
  CORE,
  isOwnerGrant,
  matches,
  type Caller,
  type Grant,
  type Principal,
  type StoredRecord,
} from "@niwa-labs/core";
import { plugin, type Offered, type Plugin, type PluginApi, type ServiceContext } from "@niwa-labs/plugin";

import { createBuiltinHostOffers } from "./builtin-sources.ts";
import { DEFAULT_CACHE_CONFIG, DerivedDocCache, type DerivedCacheConfig } from "./cache.ts";
import {
  formatTarget,
  GLANCE_SLICE,
  parseTarget,
  redactProgressForAudience,
  SCOPE_ROOTS_PROVIDER,
  SEVERITY_RANK,
  SURFACE_CATALOG_ACTION,
  SURFACE_EXPLAIN_ACTION,
  SURFACE_READ_ACTION,
  SURFACE_RESOLVE_ACTION,
  SURFACE_SOURCE,
  surfaceLiveChannel,
  target,
  UI_MODULE,
  type Audience,
  type ExplainSection,
  type GlanceDoc,
  type Item,
  type ReadContext,
  type ReadResult,
  type Ref,
  type ResolvedScope,
  type ScopeHint,
  type ScopeRootEntry,
  type SectionDoc,
  type SectionStatus,
  type Severity,
  type SliceContext,
  type SliceSpec,
  type Source,
  type Stamp,
  type SurfaceCatalogOutput,
  type SurfaceExplainInput,
  type SurfaceExplainOutput,
  type SurfaceReadInput,
  type SurfaceReadOutput,
  type SurfaceResolveInput,
  type SurfaceResolveOutput,
  type SurfacesOptions,
  type Target,
  type UiModule,
  type ViewConditionContext,
  type ViewId,
  type ViewSectionSpec,
  type ViewSpec,
} from "./contract.ts";
import { buildSurfaceRegistry, SurfaceConfigError, type SurfaceRegistry } from "./registry.ts";
import {
  localHourAt,
  principalOfCaller,
  resolveAudience,
  resolveScope,
  scopeCacheKey,
} from "./scope.ts";
import { SourceManager, type SourceRuntimeClock } from "./source-runtime.ts";

const DEFAULT_SECTION_LIMIT = 8;
const MAX_ACTIVE_LIVE_SUBJECTS = 256;

const ACCESS_MUTATION_TYPES: ReadonlySet<string> = new Set([
  CORE.accessClosed,
  CORE.accessGranted,
  CORE.accessSwitched,
  CORE.accessProfile,
  CORE.accessAnswered,
]);

function subjectKeyOf(principal: Pick<Principal, "kind" | "id">): string {
  return `${principal.kind}:${String(principal.id)}`;
}

function refKeyOf(ref: Ref): string {
  if (ref.kind === "pr" && "repo" in ref && "number" in ref) {
    return `pr:${ref.repo}:${String(ref.number)}`;
  }
  if (ref.kind === "app" && "id" in ref) {
    return `app:${ref.id}:${"digest" in ref && ref.digest ? ref.digest : ""}`;
  }
  return `${ref.kind}:${"id" in ref ? ref.id : ""}`;
}

function grantFingerprint(rights: Grant | "unlimited"): string {
  if (rights === "unlimited") return "u";
  if (rights.rules.length === 0) return "0";
  const hash = createHash("sha256");
  for (const r of rights.rules) {
    hash.update(`${r.verb}:${r.name}:${r.target ?? ""}:${r.ask ? "1" : "0"}\n`);
  }
  return hash.digest("hex").slice(0, 12);
}

function makeCanCall(rights: Grant | "unlimited", effectOf: (name: string) => string | undefined) {
  return (actionName: string, actionTarget?: string): boolean => {
    if (rights === "unlimited" || isOwnerGrant(rights)) return true;
    const eff = effectOf(actionName);
    return rights.rules.some((r) => {
      if (r.verb !== "call") return false;
      if (!matches(r.name, actionName)) return false;
      if (eff === "irreversible" && r.name.includes("*")) return false;
      if (r.target !== undefined) {
        if (actionTarget === undefined || !matches(r.target, actionTarget)) return false;
      }
      return true;
    });
  };
}

function makeCanEmit(rights: Grant | "unlimited") {
  return (typeName: string): boolean => {
    if (rights === "unlimited" || isOwnerGrant(rights)) return true;
    return rights.rules.some((r) => r.verb === "emit" && matches(r.name, typeName));
  };
}

function earliestDeadlineOf(item: Item): number | undefined {
  let best: number | undefined;
  for (const m of item.measures) {
    if (m.kind === "time" && (m.meaning === "due" || m.meaning === "cooldown" || m.meaning === "reset" || m.meaning === "fire")) {
      if (best === undefined || m.at < best) best = m.at;
    }
  }
  return best;
}

function needsDecision(item: Item): boolean {
  return item.decisionKey !== undefined || item.severity === "urgent" || item.severity === "act";
}

function scopeMatchScore(item: Item, scope: ResolvedScope): number {
  if (scope.session !== undefined && item.session === scope.session) return 3;
  if (scope.run !== undefined && item.run === scope.run) return 2;
  if (scope.root !== undefined && item.root === scope.root) return 1;
  return 0;
}

/** Deterministic ranking: decisions first, then severity, scope match, and recency. */
function rankItems(items: readonly Item[], scope: ResolvedScope): Item[] {
  return [...items].sort((a, b) => {
    // 1. Needs decision first
    const decA = needsDecision(a) ? 1 : 0;
    const decB = needsDecision(b) ? 1 : 0;
    if (decA !== decB) return decB - decA;

    // 2. Severity descending
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;

    // 3. Nearest deadline ascending (items with deadlines ahead of those without)
    const dueA = earliestDeadlineOf(a);
    const dueB = earliestDeadlineOf(b);
    if (dueA !== undefined && dueB !== undefined && dueA !== dueB) return dueA - dueB;
    if (dueA !== undefined && dueB === undefined) return -1;
    if (dueA === undefined && dueB !== undefined) return 1;

    // 4. Current task/project scope match descending
    const scDiff = scopeMatchScore(b, scope) - scopeMatchScore(a, scope);
    if (scDiff !== 0) return scDiff;

    // 5. Optional recency hint descending
    if (a.sortAt !== undefined && b.sortAt !== undefined && a.sortAt !== b.sortAt) {
      return b.sortAt - a.sortAt;
    }

    // 6. Stable ID ascending
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * Deduplicate items strictly by `decisionKey` (NEVER by title/text!) and exact `id`.
 * Items sharing a `decisionKey` merge into one canonical item keeping the highest-priority
 * representation and aggregating all back-references in `related`.
 */
function deduplicateItems(items: readonly Item[]): Item[] {
  const byDecision = new Map<string, Item[]>();
  const byId = new Map<string, Item>();
  const orderedKeys: Array<{ readonly kind: "decision" | "id"; readonly key: string }> = [];

  for (const item of items) {
    if (item.decisionKey !== undefined) {
      let group = byDecision.get(item.decisionKey);
      if (group === undefined) {
        group = [];
        byDecision.set(item.decisionKey, group);
        orderedKeys.push({ kind: "decision", key: item.decisionKey });
      }
      group.push(item);
    } else if (!byId.has(item.id)) {
      byId.set(item.id, item);
      orderedKeys.push({ kind: "id", key: item.id });
    }
  }

  const out: Item[] = [];
  for (const entry of orderedKeys) {
    if (entry.kind === "id") {
      out.push(byId.get(entry.key)!);
      continue;
    }
    const group = byDecision.get(entry.key)!;
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    // Choose primary: highest severity -> owner request ref -> earliest deadline -> stable id.
    const sorted = [...group].sort((a, b) => {
      const sev = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
      if (sev !== 0) return sev;
      const reqA = a.subject.kind === "request" ? 1 : 0;
      const reqB = b.subject.kind === "request" ? 1 : 0;
      if (reqA !== reqB) return reqB - reqA;
      const dueA = earliestDeadlineOf(a);
      const dueB = earliestDeadlineOf(b);
      if (dueA !== undefined && dueB !== undefined && dueA !== dueB) return dueA - dueB;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const primary = sorted[0]!;
    const relatedMap = new Map<string, Ref>();
    const primaryRefKey = refKeyOf(primary.subject);
    for (const r of primary.related ?? []) {
      const k = refKeyOf(r);
      if (k !== primaryRefKey) relatedMap.set(k, r);
    }
    let minNextChangeAt = primary.nextChangeAt;
    let progress = primary.progress;
    for (let i = 1; i < sorted.length; i += 1) {
      const other = sorted[i]!;
      if (progress === undefined && other.progress !== undefined) {
        progress = other.progress;
      }
      const k = refKeyOf(other.subject);
      if (k !== primaryRefKey) relatedMap.set(k, other.subject);
      for (const r of other.related ?? []) {
        const rk = refKeyOf(r);
        if (rk !== primaryRefKey) relatedMap.set(rk, r);
      }
      if (
        other.nextChangeAt !== undefined &&
        (minNextChangeAt === undefined || other.nextChangeAt < minNextChangeAt)
      ) {
        minNextChangeAt = other.nextChangeAt;
      }
    }
    out.push({
      ...primary,
      ...(relatedMap.size > 0 ? { related: [...relatedMap.values()] } : {}),
      ...(progress === undefined ? {} : { progress }),
      ...(minNextChangeAt === undefined ? {} : { nextChangeAt: minNextChangeAt }),
    });
  }

  return out;
}

function itemMatchesScope(item: Item, scope: ResolvedScope, scopeMode: SliceSpec["scopeMode"]): boolean {
  if (scope.kind === "global") return true;
  if (scope.kind === "empty") return false;
  if (scopeMode === "global" || scopeMode === "any") return true;

  if (scope.kind === "session") {
    if (item.session !== undefined) return item.session === scope.session;
    if (scope.root !== undefined && item.root !== undefined) return item.root === scope.root;
    return false;
  }
  if (scope.kind === "run") {
    if (item.run !== undefined) return item.run === scope.run;
    if (scope.root !== undefined && item.root !== undefined) return item.root === scope.root;
    return false;
  }
  if (scope.kind === "project") {
    if (item.root !== undefined) return item.root === scope.root;
    return false;
  }
  return true;
}

/** Public revision digest computed strictly over the authorized visible GlanceDoc (never raw host seq!). */
function computePublicRev(doc: GlanceDoc): string {
  const stable = {
    view: doc.view,
    audience: doc.audience,
    scope: doc.scope,
    quiet: doc.quiet ?? false,
    sections: doc.sections.map((s) => ({
      id: s.id,
      status: s.status,
      observedAt: s.observedAt,
      error: s.error,
      total: s.total,
      items: s.items,
      more: s.more,
      globalUrgent: s.globalUrgent,
    })),
  };
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex").slice(0, 24);
}

function readWebOrigin(home: string): string | undefined {
  try {
    const file = join(home, "run", "web.json");
    if (!existsSync(file)) return undefined;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { origin?: unknown };
    if (
      typeof raw.origin === "string" &&
      /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+\.localhost)(?::\d+)?$/i.test(raw.origin)
    ) {
      return raw.origin;
    }
  } catch {
    // Ignore absent or malformed web endpoint file.
  }
  return undefined;
}

function webUrlForTarget(origin: string, canonical: string, t: Target): string {
  if (t.type === "entity" && t.ref.kind === "app" && "id" in t.ref) {
    const digest = "digest" in t.ref && t.ref.digest ? `${encodeURIComponent(t.ref.digest)}/` : "";
    return `${origin}/a/${encodeURIComponent(t.ref.id)}/${digest}`;
  }
  return `${origin}/?target=${encodeURIComponent(canonical)}`;
}

export interface SurfaceEngineInternalOptions extends SurfacesOptions {
  /** Override 50ms coalescing window (primarily for deterministic fast tests). */
  readonly coalesceMs?: number;
}

class SurfaceEngine {
  readonly epoch: string;
  readonly registry: SurfaceRegistry;
  readonly cache: DerivedDocCache;
  readonly sources: SourceManager;
  private readonly cacheConfig: DerivedCacheConfig;
  private globalPolicyEpoch = 1;
  private readonly subjectPolicyEpochs = new Map<string, number>();
  private readonly activeLiveSubjects = new Map<string, { readonly principal: Principal; lastSeenAt: number }>();
  private readonly rootsProviders: Array<() => readonly ScopeRootEntry[]>;
  private serviceCtx: ServiceContext | undefined;

  constructor(
    private readonly api: PluginApi,
    private readonly options: SurfaceEngineInternalOptions,
    registry: SurfaceRegistry,
    rootsProviders: readonly (() => readonly ScopeRootEntry[])[],
  ) {
    this.epoch = `e-${randomBytes(6).toString("hex")}`;
    this.registry = registry;
    this.cacheConfig = {
      maxVariantsPerSubject: options.cache?.maxVariantsPerSubject ?? DEFAULT_CACHE_CONFIG.maxVariantsPerSubject,
      maxTotalBytes: options.cache?.maxTotalBytes ?? DEFAULT_CACHE_CONFIG.maxTotalBytes,
      idleTtlMs: options.cache?.idleTtlMs ?? DEFAULT_CACHE_CONFIG.idleTtlMs,
      maxValidUntilMs: Math.min(
        DEFAULT_CACHE_CONFIG.maxValidUntilMs,
        options.cache?.maxValidUntilMs ?? DEFAULT_CACHE_CONFIG.maxValidUntilMs,
      ),
    };
    this.cache = new DerivedDocCache(this.cacheConfig);
    this.rootsProviders = [...rootsProviders];
    if (options.roots !== undefined) {
      this.rootsProviders.unshift(options.roots);
    }

    const clock: SourceRuntimeClock = {
      now: () => this.now(),
      schedule: (at, fn) => {
        if (this.serviceCtx !== undefined) {
          return this.serviceCtx.schedule(at, fn);
        }
        const delay = Math.max(0, at - Date.now());
        const timer = setTimeout(fn, delay);
        return () => clearTimeout(timer);
      },
    };

    this.sources = new SourceManager(registry.sources, {
      clock,
      journal: () => api.journal?.(),
      coalesceMs: options.coalesceMs,
      onMutated: (sourceId, partition, rev) => {
        this.notifyLiveStale(sourceId, partition, rev);
      },
    });
  }

  now(): number {
    return this.serviceCtx?.now() ?? Date.now();
  }

  async start(ctx: ServiceContext): Promise<() => void> {
    this.serviceCtx = ctx;
    // Subscribe BEFORE taking initial snapshots (§2.3 step 1).
    const unsubCommit = this.api.onCommit((records) => this.handleCommit(records));
    this.sources.start();
    await this.sources.warm();

    return () => {
      unsubCommit();
      this.sources.stop();
      this.cache.purgeAll();
      this.activeLiveSubjects.clear();
      this.serviceCtx = undefined;
    };
  }

  private handleCommit(records: readonly StoredRecord[]): void {
    if (records.length === 0) return;

    // 1. Policy mutation / revocation detection (immediate cache purge + live revocation notice!).
    let globalPolicyChanged = false;
    const affectedSubjects = new Map<string, Principal>();

    for (const rec of records) {
      if (!ACCESS_MUTATION_TYPES.has(rec.type)) continue;
      if (rec.type === CORE.accessSwitched || rec.type === CORE.accessProfile) {
        globalPolicyChanged = true;
      } else {
        const data = rec.data as { principal?: { kind?: string; id?: string } };
        if (data?.principal?.kind && data?.principal?.id) {
          const p = {
            kind: data.principal.kind as Principal["kind"],
            id: data.principal.id as Principal["id"],
          };
          affectedSubjects.set(subjectKeyOf(p), p);
        } else {
          globalPolicyChanged = true;
        }
      }
    }

    if (globalPolicyChanged) {
      this.globalPolicyEpoch += 1;
      this.cache.purgeAll();
      const now = this.now();
      for (const { principal } of this.activeLiveSubjects.values()) {
        const sKey = subjectKeyOf(principal);
        const subEpoch = this.subjectPolicyEpochs.get(sKey) ?? 0;
        const policy = `p${String(this.globalPolicyEpoch)}:${String(subEpoch)}`;
        this.api.live(surfaceLiveChannel(principal), {
          channel: surfaceLiveChannel(principal),
          data: { topic: "surface.revoked", revoked: true, epoch: this.epoch, policy, at: now },
        });
      }
    } else if (affectedSubjects.size > 0) {
      const now = this.now();
      for (const [sKey, principal] of affectedSubjects) {
        const nextSub = (this.subjectPolicyEpochs.get(sKey) ?? 0) + 1;
        this.subjectPolicyEpochs.set(sKey, nextSub);
        this.cache.purgeSubject(sKey);
        const policy = `p${String(this.globalPolicyEpoch)}:${String(nextSub)}`;
        this.api.live(surfaceLiveChannel(principal), {
          channel: surfaceLiveChannel(principal),
          data: { topic: "surface.revoked", revoked: true, epoch: this.epoch, policy, at: now },
        });
      }
    }

    // 2. Forward commit to domain sources (excluding internal call bookkeeping).
    const domainRecords = records.filter(
      (r) => r.type !== CORE.callBegan && r.type !== CORE.callSettled && r.type !== CORE.subscriptionPosition,
    );
    if (domainRecords.length > 0) {
      this.sources.onCommit(domainRecords);
    }
  }

  private notifyLiveStale(_sourceId: string, _partition: string, _rev: string): void {
    const now = this.now();
    // Emit scoped staleness notifications without foreign IDs or global seq counters.
    for (const [sKey, entry] of this.activeLiveSubjects) {
      if (now - entry.lastSeenAt > this.cacheConfig.idleTtlMs * 5) {
        this.activeLiveSubjects.delete(sKey);
        continue;
      }
      const subEpoch = this.subjectPolicyEpochs.get(sKey) ?? 0;
      const policy = `p${String(this.globalPolicyEpoch)}:${String(subEpoch)}`;
      const channel = surfaceLiveChannel(entry.principal);
      this.api.live(channel, {
        channel,
        data: { topic: "surface.stale", epoch: this.epoch, policy, at: now },
      });
    }
  }

  private policyFor(principal: Principal, rights: Grant | "unlimited"): string {
    const sKey = subjectKeyOf(principal);
    const subEpoch = this.subjectPolicyEpochs.get(sKey) ?? 0;
    return `p${String(this.globalPolicyEpoch)}:${String(subEpoch)}:${grantFingerprint(rights)}`;
  }

  private collectRoots(): ScopeRootEntry[] {
    const out: ScopeRootEntry[] = [];
    const seen = new Set<string>();
    for (const provider of this.rootsProviders) {
      try {
        for (const entry of provider()) {
          if (!seen.has(entry.id)) {
            seen.add(entry.id);
            out.push(entry);
          }
        }
      } catch {
        // Isolate failing root provider so surface reads stay available.
      }
    }
    return out;
  }

  private isQuiet(localHour: number, now: number): { readonly quiet: boolean; readonly error?: string } {
    const q = this.options.notifications?.quiet;
    if (q === undefined || q === false) return { quiet: false };
    if (q === true) return { quiet: true };
    try {
      return { quiet: Boolean(q({ localHour, now })) };
    } catch (err) {
      // Policy callback error fails closed on notification quiet check.
      return { quiet: true, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private buildReadContext(
    caller: Caller,
    scopeHint: ScopeHint | undefined,
    requestedAudience: Audience | undefined,
  ): { readonly auth: ReadContext; readonly subjectKey: string } {
    const principal = principalOfCaller(caller);
    const rights = this.api.rights(caller);
    const isOwner = caller.kind === "host" || (principal.kind === "owner" && (rights === "unlimited" || isOwnerGrant(rights)));
    const audience = resolveAudience(caller, principal, rights, requestedAudience);
    const roots = this.collectRoots();
    const scope = resolveScope(scopeHint, roots);
    const policy = this.policyFor(principal, rights);
    const subjectKey = subjectKeyOf(principal);

    // Track subject for scoped live staleness notices (bounded map).
    if (this.activeLiveSubjects.size >= MAX_ACTIVE_LIVE_SUBJECTS && !this.activeLiveSubjects.has(subjectKey)) {
      const oldest = this.activeLiveSubjects.keys().next().value as string | undefined;
      if (oldest !== undefined) this.activeLiveSubjects.delete(oldest);
    }
    this.activeLiveSubjects.set(subjectKey, { principal, lastSeenAt: this.now() });

    const auth: ReadContext = {
      caller,
      principal,
      grant: rights,
      policy,
      audience,
      scope,
      isOwner,
      canCall: makeCanCall(rights, (n) => this.api.effectOf(n)),
      canEmit: makeCanEmit(rights),
    };
    return { auth, subjectKey };
  }

  private resolveViewId(
    input: { readonly view?: string; readonly placement?: string },
    condCtx: ViewConditionContext,
    rulesApplied: string[],
  ): { readonly viewId: ViewId | false; readonly viewSpec?: ViewSpec } {
    if (input.view !== undefined) {
      const spec = this.registry.views.get(input.view);
      if (spec === undefined) {
        return { viewId: false };
      }
      rulesApplied.push(`view:${input.view}`);
      return { viewId: input.view, viewSpec: spec };
    }

    const placementId = input.placement ?? "cockpit.home";
    const binding = this.registry.placements.get(placementId);
    if (binding === undefined) {
      const fallback = this.registry.views.get("home");
      rulesApplied.push(`placement:${placementId}->default(home)`);
      return fallback ? { viewId: "home", viewSpec: fallback } : { viewId: false };
    }
    if (binding === false) {
      rulesApplied.push(`placement:${placementId}->disabled`);
      return { viewId: false };
    }
    let resolvedId: ViewId | false;
    if (typeof binding === "function") {
      try {
        resolvedId = binding(condCtx);
        rulesApplied.push(`placement:${placementId}->fn(${String(resolvedId)})`);
      } catch {
        // Error isolation (§2.5): policy/placement error fails closed for hook placements, falls back to "line" otherwise.
        resolvedId = placementId.startsWith("hook.") ? false : "line";
        rulesApplied.push(`placement:${placementId}->error-fallback(${String(resolvedId)})`);
      }
    } else {
      resolvedId = binding;
      rulesApplied.push(`placement:${placementId}->${resolvedId}`);
    }
    if (resolvedId === false) return { viewId: false };
    const spec = this.registry.views.get(resolvedId);
    if (spec === undefined) return { viewId: false };
    return { viewId: resolvedId, viewSpec: spec };
  }

  private compileView(params: {
    readonly viewId: ViewId;
    readonly viewSpec: ViewSpec;
    readonly auth: ReadContext;
    readonly condCtx: ViewConditionContext;
    readonly maxItemsOverride?: number;
    readonly rulesApplied: string[];
  }): {
    readonly doc: GlanceDoc;
    readonly sourceRevs: Map<string, string>;
    readonly explainSections: ExplainSection[];
    readonly nextChangeAt?: number;
    readonly allColdLoading: boolean;
  } {
    const { viewId, viewSpec, auth, condCtx, maxItemsOverride, rulesApplied } = params;
    const sourceRevs = new Map<string, string>();
    const sections: SectionDoc[] = [];
    const explainSections: ExplainSection[] = [];
    const displayedIds = new Set<string>();
    const displayedDecisionKeys = new Set<string>();
    let earliestNextChange: number | undefined;
    let totalSlicesChecked = 0;
    let coldLoadingSlices = 0;

    const noteNextChange = (at: number | undefined): void => {
      if (at === undefined || !Number.isFinite(at)) return;
      if (earliestNextChange === undefined || at < earliestNextChange) {
        earliestNextChange = at;
      }
    };

    const evaluateSection = (
      sec: ViewSectionSpec,
      idx: number,
      isGlobalUrgentPass: boolean,
    ): void => {
      const secId = sec.id ?? `section-${String(idx)}`;

      if (sec.when !== undefined) {
        try {
          if (!sec.when(condCtx)) {
            rulesApplied.push(`section:${secId}:when=false`);
            return;
          }
        } catch {
          // Callback error hides the problematic section cleanly (§2.5).
          rulesApplied.push(`section:${secId}:when=error-hidden`);
          return;
        }
      }

      const activeSlices: string[] = [];
      const collectedItems: Item[] = [];
      let worstStatus: SectionStatus = "fresh";
      let observedAt: number | undefined;
      let sectionError: string | undefined;
      let sliceMore: Target | undefined = sec.more;
      let anyKnownSource = false;

      const effectiveSectionMinSev: Severity =
        sec.minSeverity ?? viewSpec.minSeverity ?? (isGlobalUrgentPass ? "urgent" : "quiet");

      for (const sliceId of sec.select) {
        const regSlice = this.registry.slices.get(sliceId);
        if (regSlice === undefined) {
          // Uninstalled domain slices are skipped cleanly in built-in views.
          continue;
        }
        const tune = this.registry.tune.get(sliceId);
        if (tune === false || (tune !== undefined && tune.enabled === false)) {
          rulesApplied.push(`tune:${sliceId}=disabled`);
          continue;
        }
        activeSlices.push(sliceId);
        if (sliceMore === undefined && regSlice.spec.more !== undefined) {
          sliceMore = regSlice.spec.more;
        }

        const srcEntry = this.registry.sources.get(regSlice.sourceId);
        if (srcEntry === undefined) continue;
        anyKnownSource = true;
        totalSlicesChecked += 1;

        const partition = srcEntry.source.partition ? srcEntry.source.partition(auth.scope) : "default";
        const partView = this.sources.read(regSlice.sourceId, partition);
        const revKey = `${regSlice.sourceId}\0${partition}`;
        sourceRevs.set(revKey, partView?.rev ?? "missing");

        if (partView === undefined || partView.status === "unavailable" || partView.status === "cold") {
          coldLoadingSlices += 1;
          worstStatus = "unavailable";
          if (partView?.error !== undefined && sectionError === undefined) {
            sectionError = partView.error;
          }
          continue;
        }
        if (partView.status === "stale" && worstStatus === "fresh") {
          worstStatus = "stale";
          if (partView.error !== undefined && sectionError === undefined) {
            sectionError = partView.error;
          }
        }
        if (partView.observedAt !== undefined) {
          observedAt = observedAt === undefined ? partView.observedAt : Math.min(observedAt, partView.observedAt);
        }

        const sliceMinSev: Severity =
          tune !== undefined && tune.minSeverity !== undefined && SEVERITY_RANK[tune.minSeverity] > SEVERITY_RANK[effectiveSectionMinSev]
            ? tune.minSeverity
            : effectiveSectionMinSev;
        if (tune !== undefined && tune.minSeverity !== undefined) {
          rulesApplied.push(`tune:${sliceId}:minSeverity=${tune.minSeverity}`);
        }

        const sliceCtx: SliceContext = {
          auth,
          scope: auth.scope,
          audience: auth.audience,
          now: condCtx.now,
        };

        // CRITICAL INVARIANT (§2.4 step 2): Authorize & scope EVERY row BEFORE counting or limiting!
        for (const rawRow of partView.rows.values()) {
          let safeRow: unknown;
          try {
            safeRow = srcEntry.source.visible(auth, rawRow);
          } catch {
            // Fail closed: row that throws in visible() is never exposed.
            continue;
          }
          if (safeRow === null || safeRow === undefined) continue;

          if (!isGlobalUrgentPass && srcEntry.source.inScope !== undefined) {
            try {
              if (!srcEntry.source.inScope(auth.scope, safeRow)) continue;
            } catch {
              continue;
            }
          }

          if (regSlice.spec.select !== undefined) {
            try {
              if (!regSlice.spec.select(safeRow, sliceCtx)) continue;
            } catch {
              continue;
            }
          }

          let item: Item | null;
          try {
            item = regSlice.spec.project(safeRow, sliceCtx);
          } catch {
            // Isolate faulty slice projection.
            continue;
          }
          if (item === null) continue;

          if (!isGlobalUrgentPass && !itemMatchesScope(item, auth.scope, regSlice.spec.scopeMode)) {
            continue;
          }

          if (SEVERITY_RANK[item.severity] < SEVERITY_RANK[sliceMinSev]) {
            continue;
          }

          if (isGlobalUrgentPass) {
            if (displayedIds.has(item.id)) continue;
            if (item.decisionKey !== undefined && displayedDecisionKeys.has(item.decisionKey)) continue;
          }

          const rowNextChange =
            item.nextChangeAt ?? srcEntry.source.nextChangeAt?.(safeRow, condCtx.now);
          noteNextChange(rowNextChange);

          const redactedProgress =
            item.progress === undefined
              ? undefined
              : redactProgressForAudience(item.progress, auth.audience);

          collectedItems.push({
            ...item,
            slice: sliceId,
            ...(redactedProgress === undefined ? {} : { progress: redactedProgress }),
            ...(rowNextChange === undefined ? {} : { nextChangeAt: rowNextChange }),
          });
        }
      }

      if (!anyKnownSource) {
        // No installed domain backs any slice in this section -> omit empty group cleanly.
        return;
      }

      // Deduplicate ONLY by `decisionKey` (and exact id), NEVER by title/text!
      const deduped = deduplicateItems(collectedItems);
      const exactTotal = worstStatus === "unavailable" && deduped.length === 0 ? null : deduped.length;
      const ranked = rankItems(deduped, auth.scope);

      const sectionLimit = Math.min(
        maxItemsOverride ?? Infinity,
        sec.maxItems ?? viewSpec.maxItems ?? DEFAULT_SECTION_LIMIT,
      );
      const displayed = Number.isFinite(sectionLimit) ? ranked.slice(0, sectionLimit) : ranked;

      for (const item of displayed) {
        displayedIds.add(item.id);
        if (item.decisionKey !== undefined) displayedDecisionKeys.add(item.decisionKey);
      }

      // Hide empty fresh sections unless section is unavailable/stale (error must remain visible!).
      if (displayed.length === 0 && worstStatus === "fresh" && !isGlobalUrgentPass) {
        explainSections.push({
          id: secId,
          title: sec.title,
          status: worstStatus,
          slices: activeSlices,
          visibleTotal: 0,
          displayed: 0,
          trimmedReason: "empty_hidden",
          ...(observedAt === undefined ? {} : { observedAt }),
        });
        return;
      }
      if (isGlobalUrgentPass && displayed.length === 0) return;

      const trimmedReason =
        exactTotal !== null && exactTotal > displayed.length
          ? `limit(${String(sectionLimit)})`
          : undefined;

      sections.push({
        id: secId,
        title: sec.title,
        status: worstStatus,
        ...(observedAt === undefined ? {} : { observedAt }),
        ...(sectionError === undefined ? {} : { error: sectionError }),
        total: exactTotal,
        items: displayed,
        ...(exactTotal !== null && exactTotal > displayed.length && sliceMore !== undefined
          ? { more: sliceMore }
          : {}),
        ...(isGlobalUrgentPass ? { globalUrgent: true } : {}),
      });

      explainSections.push({
        id: secId,
        title: sec.title,
        status: worstStatus,
        slices: activeSlices,
        visibleTotal: exactTotal,
        displayed: displayed.length,
        ...(trimmedReason === undefined ? {} : { trimmedReason }),
        ...(observedAt === undefined ? {} : { observedAt }),
        ...(sectionError === undefined ? {} : { error: sectionError }),
      });
    };

    for (let i = 0; i < viewSpec.sections.length; i += 1) {
      evaluateSection(viewSpec.sections[i]!, i, false);
    }

    // Separate global urgent group when scoped to a project & policy allows it (never "+N hidden outside project").
    if (viewSpec.includeGlobalUrgent && auth.scope.kind === "project") {
      const globalUrgentSlices = [...this.registry.slices.values()]
        .filter((s) => s.spec.globalUrgent === true || s.spec.id === "requests.open" || s.spec.id === "swarm.decisions" || s.spec.id === "pools.operations")
        .map((s) => s.spec.id);
      if (globalUrgentSlices.length > 0) {
        evaluateSection(
          {
            id: "global.urgent",
            title: "Urgent elsewhere",
            select: globalUrgentSlices,
            minSeverity: "urgent",
            maxItems: 3,
            more: target.view("inbox"),
            globalUrgent: true,
          },
          viewSpec.sections.length,
          true,
        );
      }
    }

    const doc: GlanceDoc = {
      view: viewId,
      audience: auth.audience,
      scope: auth.scope,
      asOf: condCtx.now,
      ...(condCtx.quiet ? { quiet: true } : {}),
      sections,
    };

    const allColdLoading = totalSlicesChecked > 0 && coldLoadingSlices === totalSlicesChecked && sections.every((s) => s.status === "unavailable" && s.items.length === 0);
    return {
      doc,
      sourceRevs,
      explainSections,
      ...(earliestNextChange === undefined ? {} : { nextChangeAt: earliestNextChange }),
      allColdLoading,
    };
  }

  /** Execute `surface.read` (host-registered non-journaling snapshot read). */
  read(caller: Caller, input: SurfaceReadInput): SurfaceReadOutput {
    const now = this.now();
    const { auth, subjectKey } = this.buildReadContext(caller, input.scope, input.audience);
    const localHour = localHourAt(now, this.options.timeZone);
    const quietRes = this.isQuiet(localHour, now);
    const condCtx: ViewConditionContext = {
      scope: auth.scope,
      audience: auth.audience,
      localHour,
      now,
      quiet: quietRes.quiet,
    };

    const rulesApplied: string[] = [];
    const { viewId, viewSpec } = this.resolveViewId(input, condCtx, rulesApplied);
    if (viewId === false || viewSpec === undefined) {
      return {
        state: "unavailable",
        reason: input.view ? `unknown view "${input.view}"` : "placement disabled",
      };
    }

    const cacheKey = [
      this.epoch,
      subjectKey,
      auth.policy,
      auth.audience,
      scopeCacheKey(auth.scope),
      this.registry.configVersion,
      viewId,
      String(input.maxItems ?? ""),
      quietRes.quiet ? "q1" : "q0",
    ].join("\0");

    // Check current source revisions for this view to validate cached doc without scanning rows.
    const currentSourceRevs = new Map<string, string>();
    for (const sec of viewSpec.sections) {
      for (const sliceId of sec.select) {
        const regSlice = this.registry.slices.get(sliceId);
        if (regSlice === undefined) continue;
        const srcEntry = this.registry.sources.get(regSlice.sourceId);
        if (srcEntry === undefined) continue;
        const part = srcEntry.source.partition ? srcEntry.source.partition(auth.scope) : "default";
        currentSourceRevs.set(`${regSlice.sourceId}\0${part}`, this.sources.partitionRev(regSlice.sourceId, part));
      }
    }

    const cached = this.cache.get(cacheKey, now, auth.policy, currentSourceRevs);
    const validUntil = now + this.cacheConfig.maxValidUntilMs;

    if (cached !== undefined) {
      if (
        input.ifStamp !== undefined &&
        input.ifStamp.epoch === this.epoch &&
        input.ifStamp.policy === auth.policy &&
        input.ifStamp.rev === cached.stamp.rev
      ) {
        return {
          state: "unchanged",
          stamp: { epoch: this.epoch, policy: auth.policy, rev: cached.stamp.rev, validUntil },
        };
      }
      return {
        state: "ok",
        value: { ...cached.doc, asOf: now },
        stamp: { epoch: this.epoch, policy: auth.policy, rev: cached.stamp.rev, validUntil },
      };
    }

    const compiled = this.compileView({
      viewId,
      viewSpec,
      auth,
      condCtx,
      ...(input.maxItems === undefined ? {} : { maxItemsOverride: input.maxItems }),
      rulesApplied,
    });

    if (compiled.allColdLoading) {
      return { state: "unavailable", retryAfterMs: 50, reason: "warming" };
    }

    const rev = computePublicRev(compiled.doc);
    const stamp: Stamp = {
      epoch: this.epoch,
      policy: auth.policy,
      rev,
      validUntil,
    };

    this.cache.set({
      key: cacheKey,
      subjectKey,
      policy: auth.policy,
      doc: compiled.doc,
      stamp,
      sourceRevs: compiled.sourceRevs,
      ...(compiled.nextChangeAt === undefined ? {} : { nextChangeAt: compiled.nextChangeAt }),
      now,
    });

    if (
      input.ifStamp !== undefined &&
      input.ifStamp.epoch === this.epoch &&
      input.ifStamp.policy === auth.policy &&
      input.ifStamp.rev === rev
    ) {
      return { state: "unchanged", stamp };
    }

    return { state: "ok", value: compiled.doc, stamp };
  }

  /** Execute `surface.resolve`. */
  resolveTarget(caller: Caller, input: SurfaceResolveInput): SurfaceResolveOutput {
    const parsedTarget: Target =
      typeof input.target === "string" ? parseTarget(input.target) : input.target;
    const canonical = formatTarget(parsedTarget);
    const webOrigin = readWebOrigin(this.api.home());
    const webUrl = webOrigin ? webUrlForTarget(webOrigin, canonical, parsedTarget) : undefined;
    const openCommand = `niwa open '${canonical}'`;

    if (parsedTarget.type === "entity") {
      const owner = this.registry.entityOwners.get(parsedTarget.ref.kind);
      const related = (this.registry.relatedByKind.get(parsedTarget.ref.kind) ?? []).map((r) => ({
        moduleId: r.moduleId,
        section: r.spec.section,
        ...(r.spec.title === undefined ? {} : { title: r.spec.title }),
        screenId: r.spec.screen,
      }));

      // If caller requested a compact layout unsupported by the owning screen, include a fallback glance summary.
      const needsFallback =
        owner === undefined ||
        (input.layout !== undefined && !owner.spec.layouts.includes(input.layout));

      let fallback: GlanceDoc | undefined;
      if (needsFallback) {
        const readRes = this.read(caller, {
          view: "line",
          ...(input.scope === undefined ? {} : { scope: input.scope }),
        });
        if (readRes.state === "ok") {
          fallback = readRes.value;
        }
      }

      if (owner === undefined) {
        return {
          found: false,
          canonical,
          target: parsedTarget,
          ...(related.length > 0 ? { related } : {}),
          ...(fallback === undefined ? {} : { fallback }),
          ...(webUrl === undefined ? {} : { webUrl }),
          openCommand,
          reason: "no registered screen for target",
        };
      }

      return {
        found: true,
        canonical,
        target: parsedTarget,
        screen: {
          moduleId: owner.moduleId,
          screenId: owner.spec.id,
          title: owner.spec.title,
          layouts: [...owner.spec.layouts],
          commands: [...owner.spec.commands],
        },
        ...(related.length > 0 ? { related } : {}),
        ...(fallback === undefined ? {} : { fallback }),
        ...(webUrl === undefined ? {} : { webUrl }),
        openCommand,
      };
    }

    if (parsedTarget.type === "screen") {
      const screen = this.registry.screensById.get(parsedTarget.id);
      if (screen === undefined) {
        return {
          found: false,
          canonical,
          target: parsedTarget,
          ...(webUrl === undefined ? {} : { webUrl }),
          openCommand,
          reason: "unknown screen",
        };
      }
      if (screen.zodParams !== undefined) {
        const check = screen.zodParams.safeParse(parsedTarget.params);
        if (!check.success) {
          return {
            found: false,
            canonical,
            target: parsedTarget,
            ...(webUrl === undefined ? {} : { webUrl }),
            openCommand,
            reason: "invalid screen params",
          };
        }
      }
      return {
        found: true,
        canonical,
        target: parsedTarget,
        screen: {
          moduleId: screen.moduleId,
          screenId: screen.spec.id,
          title: screen.spec.title,
          layouts: [...screen.spec.layouts],
          commands: [...screen.spec.commands],
        },
        ...(webUrl === undefined ? {} : { webUrl }),
        openCommand,
      };
    }

    // View target
    const viewExists = this.registry.views.has(parsedTarget.id);
    const readRes = viewExists
      ? this.read(caller, {
          view: parsedTarget.id,
          ...(parsedTarget.scope === undefined ? {} : { scope: parsedTarget.scope }),
        })
      : undefined;

    return {
      found: viewExists,
      canonical,
      target: parsedTarget,
      ...(readRes !== undefined && readRes.state === "ok" ? { fallback: readRes.value } : {}),
      ...(webUrl === undefined ? {} : { webUrl }),
      openCommand,
      ...(viewExists ? {} : { reason: "unknown view" }),
    };
  }

  /** Execute `surface.catalog`. */
  catalog(): SurfaceCatalogOutput {
    return {
      nav: [...this.registry.nav],
      favorites: [...this.registry.favorites],
      modules: this.registry.modules.map((m) => ({
        id: m.id,
        plugin: m.plugin,
        entry: m.entry,
        digest: m.digest,
        ...(m.styles === undefined ? {} : { styles: [...m.styles] }),
        screens: m.screens.map((s) => ({
          id: s.id,
          title: s.title,
          params: s.params,
          ...(s.owns === undefined ? {} : { owns: s.owns }),
          layouts: [...s.layouts],
          commands: [...s.commands],
          ...(s.description === undefined ? {} : { description: s.description }),
        })),
        ...(m.related === undefined ? {} : { related: [...m.related] }),
        ...(m.records === undefined ? {} : { records: [...m.records] }),
      })),
      views: [...this.registry.views.keys()],
      placements: [...this.registry.placements.keys()],
      epoch: this.epoch,
    };
  }

  /** Execute `surface.explain` (never lists or counts unauthorized objects!). */
  explain(caller: Caller, input: SurfaceExplainInput): SurfaceExplainOutput {
    const now = this.now();
    const { auth, subjectKey } = this.buildReadContext(caller, input.scope, input.audience);
    const localHour = localHourAt(now, this.options.timeZone);
    const quietRes = this.isQuiet(localHour, now);
    const condCtx: ViewConditionContext = {
      scope: auth.scope,
      audience: auth.audience,
      localHour,
      now,
      quiet: quietRes.quiet,
    };

    const rulesApplied: string[] = [];
    if (quietRes.quiet) {
      rulesApplied.push(quietRes.error ? "notifications.quiet=error-fail-closed" : "notifications.quiet=true");
    }
    const { viewId, viewSpec } = this.resolveViewId(input, condCtx, rulesApplied);
    if (viewId === false || viewSpec === undefined) {
      return {
        view: input.view ?? "none",
        ...(input.placement === undefined ? {} : { placement: input.placement }),
        audience: auth.audience,
        scope: auth.scope,
        asOf: now,
        quiet: quietRes.quiet,
        sections: [],
        rulesApplied,
        cache: {
          hit: false,
          bytes: this.cache.bytes,
          variants: this.cache.variantsFor(subjectKey),
        },
      };
    }

    const cacheKey = [
      this.epoch,
      subjectKey,
      auth.policy,
      auth.audience,
      scopeCacheKey(auth.scope),
      this.registry.configVersion,
      viewId,
      "",
      quietRes.quiet ? "q1" : "q0",
    ].join("\0");

    const currentSourceRevs = new Map<string, string>();
    for (const sec of viewSpec.sections) {
      for (const sliceId of sec.select) {
        const regSlice = this.registry.slices.get(sliceId);
        if (regSlice === undefined) continue;
        const srcEntry = this.registry.sources.get(regSlice.sourceId);
        if (srcEntry === undefined) continue;
        const part = srcEntry.source.partition ? srcEntry.source.partition(auth.scope) : "default";
        currentSourceRevs.set(`${regSlice.sourceId}\0${part}`, this.sources.partitionRev(regSlice.sourceId, part));
      }
    }
    const cached = this.cache.get(cacheKey, now, auth.policy, currentSourceRevs);
    const compiled = this.compileView({
      viewId,
      viewSpec,
      auth,
      condCtx,
      rulesApplied,
    });

    return {
      view: viewId,
      ...(input.placement === undefined ? {} : { placement: input.placement }),
      audience: auth.audience,
      scope: auth.scope,
      asOf: now,
      quiet: quietRes.quiet,
      sections: compiled.explainSections,
      rulesApplied,
      cache: {
        hit: cached !== undefined,
        bytes: this.cache.bytes,
        variants: this.cache.variantsFor(subjectKey),
        ...(cached?.stamp.validUntil === undefined ? {} : { validUntil: cached.stamp.validUntil }),
      },
    };
  }
}

/**
 * Create the `@niwa-labs/surface` host plugin (§2.5).
 *
 * Must be installed after all domain plugins that offer `SURFACE_SOURCE`,
 * `GLANCE_SLICE`, or `UI_MODULE` (which `compose()` guarantees automatically).
 */
export function surfaces(options: SurfaceEngineInternalOptions = {}): Plugin {
  return plugin(
    "surface",
    (api) => {
      const builtin = createBuiltinHostOffers(api);

      // Read all offers from installed producers during setup (enforces producer-before-surface order!).
      const offeredSources: Offered<Source<any, any, any>>[] = [
        ...builtin.sources.map((value) => ({ plugin: "surface" as Plugin["name"], value })),
        ...api.offers(SURFACE_SOURCE),
      ];
      const offeredSlices: Offered<SliceSpec<any>>[] = [
        ...builtin.slices.map((value) => ({ plugin: "surface" as Plugin["name"], value })),
        ...api.offers(GLANCE_SLICE),
      ];
      const offeredModules: Offered<UiModule>[] = [
        { plugin: "surface" as Plugin["name"], value: builtin.uiModule },
        ...api.offers(UI_MODULE),
      ];
      const rootsProviders = api.offers(SCOPE_ROOTS_PROVIDER).map((o) => o.value);

      const registry = buildSurfaceRegistry({
        sources: offeredSources,
        slices: offeredSlices,
        modules: offeredModules,
        options,
      });

      const engine = new SurfaceEngine(api, options, registry, rootsProviders);

      api.service(async (ctx) => engine.start(ctx));

      // `surface.read` uses host-registered `snapshotRead: true` (0 journal rows on reads!).
      api.action(
        action(SURFACE_READ_ACTION, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          snapshotRead: true,
          run: (input, ctx) => engine.read(ctx.caller, input),
        }),
      );

      api.action(
        action(SURFACE_RESOLVE_ACTION, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => engine.resolveTarget(ctx.caller, input),
        }),
      );

      api.action(
        action(SURFACE_CATALOG_ACTION, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: () => engine.catalog(),
        }),
      );

      api.action(
        action(SURFACE_EXPLAIN_ACTION, {
          recovery: "repeat",
          effect: "read",
          world: "niwa",
          run: (input, ctx) => engine.explain(ctx.caller, input),
        }),
      );

      api.summarize(() => ({
        sources: registry.sources.size,
        slices: registry.slices.size,
        modules: registry.modules.length,
        views: registry.views.size,
        cachedDocs: engine.cache.size,
      }));
    },
    { summary: "Surface projections, glance views, and UI catalog" },
  );
}

export { SurfaceConfigError };
