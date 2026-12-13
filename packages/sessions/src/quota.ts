/**
 * Subscription pools, nested lanes, and deterministic multi-provider route resolution.
 *
 * Keeps credential-to-route mapping strictly inside host configuration: a pool id names one
 * subscription/account independent of harness renames, model substrings, or secret hashes.
 * Supports `quotas` (`strict` and compatibility mode), binding-level `quotaPool` defaults, and
 * backward-compatible `caps` ceilings (standalone or intersecting with `quotas`).
 */

import { createHash } from "node:crypto";

import { stableJson } from "@niwa-labs/core";
import type { HarnessBinding } from "@niwa-labs/harness";

import type { SessionPoolOptions } from "./pool.ts";
import { SessionRefusal } from "./refusal.ts";

/** Safe positive integer concurrency ceiling. */
export type Limit = number;

/** Target subscription pool and optional nested lane within that pool. */
export interface Route {
  readonly pool: string;
  readonly lane?: string;
}

/** Alias for `Route` for explicit disambiguation in consumers. */
export type PoolRoute = Route;

/** Per-harness installation route table. */
export interface BindingRoute {
  readonly default?: Route;
  /** Exact canonical model id -> route. */
  readonly models?: Readonly<Record<string, Route>>;
  /** Literal namespace prefix including separator (e.g. `"openai/"`) -> route. */
  readonly prefixes?: Readonly<Record<string, Route>>;
  /** When true, forbids falling back to `default` / `quotaPool` when a model fails to match. */
  readonly requireModelMatch?: boolean;
}

/** Optional per-pool sibling resilience switches. */
export interface PoolResilienceConfig {
  /** Opt-in shared transient breaker (default false). */
  readonly transientBreaker?: boolean;
  /** Coordinated overload smoothing across sibling sessions (default true). */
  readonly overloadSmoothing?: boolean;
}

/** Configuration for one host subscription pool. */
export interface PoolConfig {
  readonly concurrency: Limit;
  readonly lanes?: Readonly<Record<string, Limit>>;
  readonly burstBaseMs?: number;
  readonly burstMaxMs?: number;
  readonly unknownQuotaProbeMs?: number;
  readonly resilience?: PoolResilienceConfig;
}

/** Host-wide subscription pool and routing configuration. */
export interface Quotas {
  readonly strict: boolean;
  readonly pools: Readonly<Record<string, PoolConfig>>;
  readonly routes: Readonly<Record<string, BindingRoute>>;
  /** Optional pinned model alias map (`alias -> canonicalModelId`). */
  readonly aliases?: Readonly<Record<string, string>>;
  /** Optional pinned catalog revision identifier. */
  readonly catalogRevision?: string;
  /** Optional credential epoch per pool id (incremented on account rotation; default 1). */
  readonly accountEpochs?: Readonly<Record<string, number>>;
}

/** Unified host capacity and process-pool configuration block. */
export interface SessionLimits {
  readonly quotas?: Quotas;
  readonly caps?: Readonly<Record<string, number>>;
  readonly pool?: SessionPoolOptions;
}

/** Scope kind persisted in `session_quota_scope`. */
export type QuotaScopeKind = "pool" | "lane" | "cap" | "harness" | "smoothing";

/** Static definition of one capacity/protection scope. */
export interface QuotaScopeSpec {
  readonly scope: string;
  readonly pool: string;
  readonly lane?: string;
  readonly harness?: string;
  readonly kind: QuotaScopeKind;
  readonly epoch: number;
  readonly cap?: number;
  readonly burstBaseMs: number;
  readonly burstMaxMs: number;
  readonly unknownQuotaProbeMs?: number;
  readonly overloadSmoothing: boolean;
  readonly transientBreaker: boolean;
}

/** Immutable route snapshot pinned onto every operation and attempt. */
export interface RouteSnapshot {
  readonly binding: string;
  readonly model?: string;
  readonly pool: string;
  readonly lane?: string;
  readonly scopes: readonly string[];
  readonly policyHash: string;
  readonly accountEpoch: number;
  readonly routeLabel: string;
  readonly modelFamily: string;
  readonly unbounded?: boolean;
}

/** Diagnostic emitted in compatibility mode for an unmapped harness installation. */
export interface QuotaDiagnostic {
  readonly harness: string;
  readonly code: "unmapped-binding";
  readonly message: string;
}

/** Error thrown at boot when `quotas` or `caps` configuration is invalid or ambiguous. */
export class QuotaConfigError extends Error {
  override name = "QuotaConfigError";
  readonly code = "QuotaConfigError";

  constructor(message: string) {
    super(message);
  }
}

/** Error thrown when a `(harness, model?)` pair cannot be resolved under the active quota policy. */
export class QuotaRouteError extends SessionRefusal {
  override name = "QuotaRouteError";

  constructor(code: string, message: string) {
    super(code, message);
  }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const DEFAULT_BURST_BASE_MS = 2_000;
export const DEFAULT_BURST_MAX_MS = 120_000;

export function poolScopeId(pool: string): string {
  return `pool:${pool}`;
}

export function laneScopeId(pool: string, lane: string): string {
  return `lane:${pool}:${lane}`;
}

export function capScopeId(harness: string): string {
  return `cap:${harness}`;
}

export function harnessScopeId(harness: string): string {
  return `harness:${harness}`;
}

export function smoothingScopeId(
  pool: string,
  epoch: number,
  kind: "overload" | "transient",
  family: string,
): string {
  return `smooth:${pool}:e${String(epoch)}:${kind}:${family}`;
}

function assertValidId(value: string, label: string): void {
  if (!ID_RE.test(value)) {
    throw new QuotaConfigError(`invalid ${label} "${value}": expected 1..128 characters matching ${ID_RE.source}`);
  }
}

function assertPositiveSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new QuotaConfigError(`${label} must be a safe positive integer, got ${String(value)}`);
  }
}

function normalizeModelKey(key: string): string {
  return key.trim().toLowerCase();
}

/** Extract canonical model family for sibling smoothing keys (never splits unrelated provider sessions). */
export function modelFamilyOf(model: string | undefined, binding: string): string {
  const raw = (model ?? binding).trim().toLowerCase();
  if (raw.length === 0) return "default";
  // Preserve provider prefix + base family segment, stripping date/effort suffixes when present.
  const sanitized = raw.replace(/[^a-z0-9._:/-]+/g, "_").slice(0, 80);
  return sanitized.length > 0 ? sanitized : "default";
}

function bindingQuotaPoolOf(binding: HarnessBinding): string | undefined {
  const raw = (binding.instance as { readonly quotaPool?: unknown }).quotaPool;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new QuotaConfigError(`harness "${binding.instance.id}" has an invalid quotaPool value`);
  }
  return raw;
}

interface CompiledBindingRoute {
  readonly harness: string;
  readonly bindingDefaultModel?: string;
  readonly defaultRoute?: Route;
  readonly exactModels: ReadonlyMap<string, Route>;
  readonly normalizedModels: ReadonlyMap<string, Route>;
  readonly prefixes: ReadonlyArray<{ readonly prefix: string; readonly normalized: string; readonly route: Route }>;
  readonly requireModelMatch: boolean;
  readonly implicitCompat: boolean;
  readonly policyHash: string;
}

/**
 * Compiled, immutable host quota and route resolver.
 *
 * Validated once at boot so invalid strict routes, unknown lanes, cyclic aliases, ambiguous keys,
 * unsafe integers, and conflicting defaults fail fast before any provider dispatch.
 */
export class QuotaPolicy {
  readonly strict: boolean;
  readonly hasQuotas: boolean;
  readonly catalogRevision?: string;
  readonly diagnostics: readonly QuotaDiagnostic[];
  readonly #pools = new Map<string, PoolConfig>();
  readonly #epochs = new Map<string, number>();
  readonly #caps = new Map<string, number>();
  readonly #aliases = new Map<string, string>();
  readonly #bindings = new Map<string, CompiledBindingRoute>();
  readonly #scopes = new Map<string, QuotaScopeSpec>();

  constructor(options: {
    readonly quotas?: Quotas;
    readonly caps?: Readonly<Record<string, number>>;
    readonly bindings?: readonly HarnessBinding[];
  }) {
    const { quotas, caps, bindings = [] } = options;
    this.hasQuotas = quotas !== undefined;
    this.strict = quotas?.strict ?? false;
    this.catalogRevision = quotas?.catalogRevision;
    const diagnostics: QuotaDiagnostic[] = [];

    // 1. Validate legacy `caps`.
    if (caps !== undefined) {
      for (const [harness, limit] of Object.entries(caps)) {
        if (harness.trim().length === 0 || /\s/.test(harness)) {
          throw new QuotaConfigError(`invalid harness id in caps: "${harness}"`);
        }
        if (!Number.isSafeInteger(limit) || limit < 1) {
          throw new TypeError(
            `the ceiling of harness "${harness}" must be a whole number of at least 1, got ${String(limit)}`,
          );
        }
        this.#caps.set(harness, limit);
      }
    }

    // 2. Validate `quotas.pools` and `accountEpochs`.
    if (quotas !== undefined) {
      if (quotas.accountEpochs !== undefined) {
        for (const [poolId, epoch] of Object.entries(quotas.accountEpochs)) {
          assertValidId(poolId, "accountEpochs pool id");
          assertPositiveSafeInt(epoch, `accountEpochs["${poolId}"]`);
          this.#epochs.set(poolId, epoch);
        }
      }

      const seenPoolKeys = new Map<string, string>();
      for (const [poolId, cfg] of Object.entries(quotas.pools)) {
        assertValidId(poolId, "pool id");
        const normPool = normalizeModelKey(poolId);
        const existingPool = seenPoolKeys.get(normPool);
        if (existingPool !== undefined) {
          throw new QuotaConfigError(`ambiguous pool ids "${existingPool}" and "${poolId}"`);
        }
        seenPoolKeys.set(normPool, poolId);

        assertPositiveSafeInt(cfg.concurrency, `pool "${poolId}" concurrency`);
        if (cfg.burstBaseMs !== undefined) {
          assertPositiveSafeInt(cfg.burstBaseMs, `pool "${poolId}" burstBaseMs`);
        }
        if (cfg.burstMaxMs !== undefined) {
          assertPositiveSafeInt(cfg.burstMaxMs, `pool "${poolId}" burstMaxMs`);
        }
        if (
          cfg.burstBaseMs !== undefined &&
          cfg.burstMaxMs !== undefined &&
          cfg.burstBaseMs > cfg.burstMaxMs
        ) {
          throw new QuotaConfigError(
            `pool "${poolId}" burstBaseMs (${String(cfg.burstBaseMs)}) exceeds burstMaxMs (${String(cfg.burstMaxMs)})`,
          );
        }
        if (cfg.unknownQuotaProbeMs !== undefined) {
          assertPositiveSafeInt(cfg.unknownQuotaProbeMs, `pool "${poolId}" unknownQuotaProbeMs`);
        }

        const epoch = this.#epochs.get(poolId) ?? 1;
        this.#pools.set(poolId, cfg);
        const burstBaseMs = cfg.burstBaseMs ?? DEFAULT_BURST_BASE_MS;
        const burstMaxMs = Math.max(burstBaseMs, cfg.burstMaxMs ?? DEFAULT_BURST_MAX_MS);
        const overloadSmoothing = cfg.resilience?.overloadSmoothing ?? true;
        const transientBreaker = cfg.resilience?.transientBreaker ?? false;

        this.#scopes.set(poolScopeId(poolId), {
          scope: poolScopeId(poolId),
          pool: poolId,
          kind: "pool",
          epoch,
          cap: cfg.concurrency,
          burstBaseMs,
          burstMaxMs,
          ...(cfg.unknownQuotaProbeMs === undefined ? {} : { unknownQuotaProbeMs: cfg.unknownQuotaProbeMs }),
          overloadSmoothing,
          transientBreaker,
        });

        if (cfg.lanes !== undefined) {
          const seenLanes = new Map<string, string>();
          for (const [laneId, laneLimit] of Object.entries(cfg.lanes)) {
            assertValidId(laneId, `lane id in pool "${poolId}"`);
            const normLane = normalizeModelKey(laneId);
            const existingLane = seenLanes.get(normLane);
            if (existingLane !== undefined) {
              throw new QuotaConfigError(
                `ambiguous lane ids "${existingLane}" and "${laneId}" in pool "${poolId}"`,
              );
            }
            seenLanes.set(normLane, laneId);
            assertPositiveSafeInt(laneLimit, `pool "${poolId}" lane "${laneId}" limit`);
            this.#scopes.set(laneScopeId(poolId, laneId), {
              scope: laneScopeId(poolId, laneId),
              pool: poolId,
              lane: laneId,
              kind: "lane",
              epoch,
              cap: laneLimit,
              burstBaseMs,
              burstMaxMs,
              ...(cfg.unknownQuotaProbeMs === undefined ? {} : { unknownQuotaProbeMs: cfg.unknownQuotaProbeMs }),
              overloadSmoothing,
              transientBreaker,
            });
          }
        }
      }

      // 3. Validate and flatten `quotas.aliases` (reject cycles and ambiguous normalized keys).
      if (quotas.aliases !== undefined) {
        const rawAliases = new Map<string, string>();
        for (const [alias, target] of Object.entries(quotas.aliases)) {
          const trimmedAlias = alias.trim();
          const trimmedTarget = target.trim();
          if (trimmedAlias.length === 0 || trimmedTarget.length === 0) {
            throw new QuotaConfigError(`invalid empty model alias entry "${alias}" -> "${target}"`);
          }
          const normAlias = normalizeModelKey(trimmedAlias);
          if (rawAliases.has(normAlias)) {
            throw new QuotaConfigError(`ambiguous model alias key "${alias}"`);
          }
          rawAliases.set(normAlias, trimmedTarget);
        }
        for (const [normAlias] of rawAliases) {
          const visited = new Set<string>([normAlias]);
          let current = rawAliases.get(normAlias)!;
          while (rawAliases.has(normalizeModelKey(current))) {
            const nextNorm = normalizeModelKey(current);
            if (visited.has(nextNorm)) {
              throw new QuotaConfigError(`cyclic model alias chain involving "${current}"`);
            }
            visited.add(nextNorm);
            current = rawAliases.get(nextNorm)!;
          }
          this.#aliases.set(normAlias, current);
        }
      }
    }

    const validateRoute = (route: Route, context: string): Route => {
      assertValidId(route.pool, `${context} pool`);
      if (quotas !== undefined) {
        const pool = this.#pools.get(route.pool);
        if (pool === undefined) {
          throw new QuotaConfigError(`${context} references unknown pool "${route.pool}"`);
        }
        if (route.lane !== undefined) {
          assertValidId(route.lane, `${context} lane`);
          if (pool.lanes?.[route.lane] === undefined) {
            throw new QuotaConfigError(
              `${context} references unknown lane "${route.lane}" in pool "${route.pool}"`,
            );
          }
        }
      } else if (route.lane !== undefined) {
        assertValidId(route.lane, `${context} lane`);
      }
      return route.lane === undefined ? { pool: route.pool } : { pool: route.pool, lane: route.lane };
    };

    // Collect all known harness ids across bindings, routes, and caps.
    const bindingById = new Map<string, HarnessBinding>();
    for (const binding of bindings) {
      bindingById.set(binding.instance.id, binding);
    }

    const allHarnessIds = new Set<string>([
      ...bindingById.keys(),
      ...(quotas ? Object.keys(quotas.routes) : []),
      ...this.#caps.keys(),
    ]);

    for (const harnessId of allHarnessIds) {
      if (harnessId.trim().length === 0 || /\s/.test(harnessId)) {
        throw new QuotaConfigError(`invalid harness id "${harnessId}" in quota routes`);
      }
      const binding = bindingById.get(harnessId);
      const bindingQuotaPool = binding === undefined ? undefined : bindingQuotaPoolOf(binding);
      const declaredRoute = quotas?.routes[harnessId];

      // Check conflicting defaults between binding.instance.quotaPool and central routes table.
      if (bindingQuotaPool !== undefined && declaredRoute?.default !== undefined) {
        if (declaredRoute.default.pool !== bindingQuotaPool) {
          throw new QuotaConfigError(
            `conflicting default quotaPool for harness "${harnessId}": binding sets "${bindingQuotaPool}", routes.default sets "${declaredRoute.default.pool}"`,
          );
        }
      }

      if (bindingQuotaPool !== undefined && quotas !== undefined && !this.#pools.has(bindingQuotaPool)) {
        throw new QuotaConfigError(
          `harness "${harnessId}" quotaPool references unknown pool "${bindingQuotaPool}"`,
        );
      }

      // If a standalone binding declares `quotaPool` without a top-level `quotas` block, synthesize a compat pool scope.
      if (bindingQuotaPool !== undefined && quotas === undefined && !this.#scopes.has(poolScopeId(bindingQuotaPool))) {
        assertValidId(bindingQuotaPool, `harness "${harnessId}" quotaPool`);
        this.#scopes.set(poolScopeId(bindingQuotaPool), {
          scope: poolScopeId(bindingQuotaPool),
          pool: bindingQuotaPool,
          kind: "pool",
          epoch: 1,
          burstBaseMs: DEFAULT_BURST_BASE_MS,
          burstMaxMs: DEFAULT_BURST_MAX_MS,
          overloadSmoothing: true,
          transientBreaker: false,
        });
      }

      const exactModels = new Map<string, Route>();
      const normalizedModels = new Map<string, Route>();
      const prefixes: Array<{ readonly prefix: string; readonly normalized: string; readonly route: Route }> = [];
      let defaultRoute: Route | undefined;

      if (declaredRoute !== undefined) {
        if (declaredRoute.default !== undefined) {
          defaultRoute = validateRoute(declaredRoute.default, `routes["${harnessId}"].default`);
        } else if (bindingQuotaPool !== undefined) {
          defaultRoute = validateRoute({ pool: bindingQuotaPool }, `binding "${harnessId}".quotaPool`);
        }

        if (declaredRoute.models !== undefined) {
          for (const [modelKey, route] of Object.entries(declaredRoute.models)) {
            const trimmed = modelKey.trim();
            if (trimmed.length === 0) {
              throw new QuotaConfigError(`routes["${harnessId}"].models contains an empty model key`);
            }
            const validated = validateRoute(route, `routes["${harnessId}"].models["${modelKey}"]`);
            const norm = normalizeModelKey(trimmed);
            if (normalizedModels.has(norm)) {
              throw new QuotaConfigError(
                `ambiguous normalized model key "${modelKey}" in routes["${harnessId}"].models`,
              );
            }
            exactModels.set(trimmed, validated);
            normalizedModels.set(norm, validated);
          }
        }

        if (declaredRoute.prefixes !== undefined) {
          const seenPrefixes = new Set<string>();
          for (const [prefix, route] of Object.entries(declaredRoute.prefixes)) {
            const trimmed = prefix.trim();
            if (trimmed.length === 0) {
              throw new QuotaConfigError(`routes["${harnessId}"].prefixes contains an empty prefix`);
            }
            const norm = normalizeModelKey(trimmed);
            if (seenPrefixes.has(norm)) {
              throw new QuotaConfigError(
                `ambiguous normalized prefix "${prefix}" in routes["${harnessId}"].prefixes`,
              );
            }
            seenPrefixes.add(norm);
            const validated = validateRoute(route, `routes["${harnessId}"].prefixes["${prefix}"]`);
            prefixes.push({ prefix: trimmed, normalized: norm, route: validated });
          }
          // Longest literal prefix first; deterministic tie-breaker by lexicographical prefix.
          prefixes.sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix));
        }
      } else if (bindingQuotaPool !== undefined) {
        defaultRoute = validateRoute({ pool: bindingQuotaPool }, `binding "${harnessId}".quotaPool`);
      }

      const requireModelMatch = declaredRoute?.requireModelMatch ?? false;
      const hasAnyRoute =
        defaultRoute !== undefined || exactModels.size > 0 || prefixes.length > 0;

      if (quotas !== undefined && !hasAnyRoute) {
        if (quotas.strict) {
          throw new QuotaConfigError(
            `strict quota mode forbids unmapped harness installation "${harnessId}"`,
          );
        }
        diagnostics.push({
          harness: harnessId,
          code: "unmapped-binding",
          message: `harness "${harnessId}" has no quota route; running in compatibility mode with an isolated single-harness scope`,
        });
      }

      const implicitCompat = !hasAnyRoute;
      if (implicitCompat) {
        const compatPool = harnessScopeId(harnessId);
        const cap = this.#caps.get(harnessId);
        this.#scopes.set(compatPool, {
          scope: compatPool,
          pool: compatPool,
          harness: harnessId,
          kind: "harness",
          epoch: 1,
          ...(cap === undefined ? {} : { cap }),
          burstBaseMs: DEFAULT_BURST_BASE_MS,
          burstMaxMs: DEFAULT_BURST_MAX_MS,
          overloadSmoothing: true,
          transientBreaker: false,
        });
      } else {
        const cap = this.#caps.get(harnessId);
        if (cap !== undefined) {
          const capId = capScopeId(harnessId);
          this.#scopes.set(capId, {
            scope: capId,
            pool: defaultRoute?.pool ?? harnessScopeId(harnessId),
            harness: harnessId,
            kind: "cap",
            epoch: defaultRoute ? (this.#epochs.get(defaultRoute.pool) ?? 1) : 1,
            cap,
            burstBaseMs: DEFAULT_BURST_BASE_MS,
            burstMaxMs: DEFAULT_BURST_MAX_MS,
            overloadSmoothing: true,
            transientBreaker: false,
          });
        }
      }

      const policyHash = createHash("sha256")
        .update(
          stableJson({
            strict: this.strict,
            harnessId,
            catalogRevision: this.catalogRevision ?? null,
            defaultRoute: defaultRoute ?? null,
            models: [...exactModels.entries()].sort(([a], [b]) => a.localeCompare(b)),
            prefixes: prefixes.map((entry) => [entry.prefix, entry.route]),
            requireModelMatch,
            cap: this.#caps.get(harnessId) ?? null,
            epochs: [...this.#epochs.entries()].sort(([a], [b]) => a.localeCompare(b)),
          }),
        )
        .digest("hex")
        .slice(0, 24);

      this.#bindings.set(harnessId, {
        harness: harnessId,
        ...(binding?.instance.model === undefined ? {} : { bindingDefaultModel: binding.instance.model }),
        ...(defaultRoute === undefined ? {} : { defaultRoute }),
        exactModels,
        normalizedModels,
        prefixes,
        requireModelMatch,
        implicitCompat,
        policyHash,
      });
    }

    this.diagnostics = diagnostics;
  }

  /** Configured legacy cap for a harness, if any. */
  capOf(harness: string): number | undefined {
    return this.#caps.get(harness);
  }

  /** Canonicalize a model id through the pinned alias table, if configured. */
  canonicalizeModel(model: string | undefined): string | undefined {
    if (model === undefined) return undefined;
    const trimmed = model.trim();
    if (trimmed.length === 0) return undefined;
    return this.#aliases.get(normalizeModelKey(trimmed)) ?? trimmed;
  }

  /** Look up one compiled scope specification by id. */
  scopeOf(scopeId: string): QuotaScopeSpec | undefined {
    return this.#scopes.get(scopeId);
  }

  /** Return all statically configured scopes (pools, lanes, caps, compatibility scopes). */
  allScopes(): readonly QuotaScopeSpec[] {
    return [...this.#scopes.values()];
  }

  /** Return all configured pools (root scopes only, including compatibility harness scopes). */
  rootScopes(): readonly QuotaScopeSpec[] {
    return [...this.#scopes.values()].filter((s) => s.kind === "pool" || s.kind === "harness");
  }

  /** Return lane scopes belonging to a pool id. */
  lanesOf(poolId: string): readonly QuotaScopeSpec[] {
    return [...this.#scopes.values()].filter((s) => s.kind === "lane" && s.pool === poolId);
  }

  /** Return the pool configuration for a pool id, if declared in `quotas.pools`. */
  poolConfig(poolId: string): PoolConfig | undefined {
    return this.#pools.get(poolId);
  }

  /**
   * Resolve `(harness, model?)` into an immutable `RouteSnapshot`.
   *
   * Precedence:
   * 1. Canonicalized model exact match in `routes[harness].models`
   * 2. Longest literal prefix in `routes[harness].prefixes`
   * 3. If `requireModelMatch` is true, refuse (no fallback)
   * 4. `routes[harness].default` (or binding `quotaPool`)
   * 5. Strict mode refuses unmapped harnesses; compat mode creates an isolated single-harness scope.
   */
  resolve(harness: string, requestedModel?: string, bindingDefaultModel?: string): RouteSnapshot {
    const compiled = this.#bindings.get(harness);
    if (compiled === undefined) {
      if (this.strict) {
        throw new QuotaRouteError(
          "route-unmatched",
          `harness "${harness}" has no configured quota route in strict mode`,
        );
      }
      const compatScope = harnessScopeId(harness);
      const effectiveModel = this.canonicalizeModel(requestedModel ?? bindingDefaultModel);
      const cap = this.#caps.get(harness);
      const scopes = [compatScope];
      if (!this.#scopes.has(compatScope)) {
        this.#scopes.set(compatScope, {
          scope: compatScope,
          pool: compatScope,
          harness,
          kind: "harness",
          epoch: 1,
          ...(cap === undefined ? {} : { cap }),
          burstBaseMs: DEFAULT_BURST_BASE_MS,
          burstMaxMs: DEFAULT_BURST_MAX_MS,
          overloadSmoothing: true,
          transientBreaker: false,
        });
      }
      return {
        binding: harness,
        ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
        pool: compatScope,
        scopes,
        policyHash: createHash("sha256").update(stableJson({ harness, cap: cap ?? null })).digest("hex").slice(0, 24),
        accountEpoch: 1,
        routeLabel: harness,
        modelFamily: modelFamilyOf(effectiveModel, harness),
        ...(cap === undefined ? { unbounded: true } : {}),
      };
    }

    const effectiveModel = this.canonicalizeModel(requestedModel ?? bindingDefaultModel ?? compiled.bindingDefaultModel);

    if (compiled.implicitCompat) {
      const compatScope = harnessScopeId(harness);
      const cap = this.#caps.get(harness);
      return {
        binding: harness,
        ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
        pool: compatScope,
        scopes: [compatScope],
        policyHash: compiled.policyHash,
        accountEpoch: 1,
        routeLabel: harness,
        modelFamily: modelFamilyOf(effectiveModel, harness),
        ...(cap === undefined ? { unbounded: true } : {}),
      };
    }

    let matched: Route | undefined;
    if (effectiveModel !== undefined) {
      matched =
        compiled.exactModels.get(effectiveModel) ??
        compiled.normalizedModels.get(normalizeModelKey(effectiveModel));
      if (matched === undefined && compiled.prefixes.length > 0) {
        const normModel = normalizeModelKey(effectiveModel);
        for (const entry of compiled.prefixes) {
          if (effectiveModel.startsWith(entry.prefix) || normModel.startsWith(entry.normalized)) {
            matched = entry.route;
            break;
          }
        }
      }
    }

    if (matched === undefined) {
      if (compiled.requireModelMatch) {
        throw new QuotaRouteError(
          "route-unmatched",
          effectiveModel === undefined
            ? `harness "${harness}" requires an explicit model matching its quota route table`
            : `model "${effectiveModel}" on harness "${harness}" does not match any configured quota route`,
        );
      }
      matched = compiled.defaultRoute;
    }

    if (matched === undefined) {
      throw new QuotaRouteError(
        "route-unmatched",
        `harness "${harness}" could not be mapped to a subscription pool`,
      );
    }

    const scopes: string[] = [poolScopeId(matched.pool)];
    if (matched.lane !== undefined) {
      scopes.push(laneScopeId(matched.pool, matched.lane));
    }
    if (this.#caps.has(harness)) {
      scopes.push(capScopeId(harness));
    }

    const accountEpoch = this.#epochs.get(matched.pool) ?? 1;
    const poolSpec = this.#scopes.get(poolScopeId(matched.pool));
    const hasFiniteCap = scopes.some((scopeId) => this.#scopes.get(scopeId)?.cap !== undefined);
    const routeLabel = matched.lane === undefined ? matched.pool : `${matched.pool}/${matched.lane}`;

    return {
      binding: harness,
      ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
      pool: matched.pool,
      ...(matched.lane === undefined ? {} : { lane: matched.lane }),
      scopes,
      policyHash: compiled.policyHash,
      accountEpoch,
      routeLabel,
      modelFamily: modelFamilyOf(effectiveModel, harness),
      ...(!hasFiniteCap && poolSpec?.cap === undefined ? { unbounded: true } : {}),
    };
  }

  /** Verify that an existing queued route snapshot is still valid under the current policy and epoch. */
  matchesSnapshot(snapshot: RouteSnapshot): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    try {
      const current = this.resolve(snapshot.binding, snapshot.model);
      if (current.pool !== snapshot.pool) {
        return { ok: false, reason: `route pool changed from "${snapshot.pool}" to "${current.pool}"` };
      }
      if (current.lane !== snapshot.lane) {
        return {
          ok: false,
          reason: `route lane changed from "${snapshot.lane ?? "none"}" to "${current.lane ?? "none"}"`,
        };
      }
      if (current.accountEpoch !== snapshot.accountEpoch) {
        return {
          ok: false,
          reason: `account epoch rotated from ${String(snapshot.accountEpoch)} to ${String(current.accountEpoch)}`,
        };
      }
      if (current.policyHash !== snapshot.policyHash) {
        return { ok: false, reason: "quota policy hash changed since operation was queued" };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }
}
