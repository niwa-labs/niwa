/**
 * `compose(plugins)` — deterministic host composition assembler (§2.5).
 *
 * Preserves the caller's relative order for all domain producer plugins,
 * places consumer plugins (such as `workflow` for `BUILTIN_WORKFLOW` and
 * `surface` for `SURFACE_SOURCE` / `GLANCE_SLICE` / `UI_MODULE`) after all
 * producers, and rejects duplicate plugins or ambiguous/cyclic orderings.
 */

import type { Plugin } from "@niwa-labs/plugin";

/** Ordering constraints optionally attached to a plugin or passed to `compose`. */
export interface ComposeOrderConstraint {
  readonly after?: readonly string[];
  readonly before?: readonly string[];
  /** Consumer tier: 0 = producer (default), 1 = workflow consumer, 2 = surface consumer. */
  readonly tier?: number;
}

export interface ComposeOptions {
  /** Additional per-plugin ordering constraints beyond built-in consumer tiers. */
  readonly constraints?: Readonly<Record<string, ComposeOrderConstraint>>;
}

export class ComposeOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComposeOrderError";
  }
}

const DEFAULT_CONSUMER_TIERS: Readonly<Record<string, number>> = {
  workflow: 1,
  surface: 2,
};

export type ComposeInputItem = Plugin | readonly Plugin[] | null | undefined | false;

function flattenPlugins(items: readonly ComposeInputItem[]): Plugin[] {
  const out: Plugin[] = [];
  for (const item of items) {
    if (item === null || item === undefined || item === false) continue;
    if (Array.isArray(item)) {
      for (const nested of item) {
        if (nested && typeof nested === "object" && nested.kind === "plugin") {
          out.push(nested);
        } else {
          throw new ComposeOrderError("compose: nested entry is not a valid Plugin");
        }
      }
      continue;
    }
    const p = item as Plugin;
    if (typeof p === "object" && p.kind === "plugin") {
      out.push(p);
    } else {
      throw new ComposeOrderError("compose: entry is not a valid Plugin");
    }
  }
  return out;
}

/**
 * Order plugins cleanly for `host.use(...compose([...]))`:
 * - Rejects duplicate plugin names.
 * - Preserves relative input order of all producers (tier 0).
 * - Places `workflow` (tier 1) after all producers so every `BUILTIN_WORKFLOW` offer is seen.
 * - Places `surface` (tier 2) last so every `SURFACE_SOURCE`, `GLANCE_SLICE`, and `UI_MODULE` offer is seen.
 * - Rejects multiple distinct consumers sharing the same consumer tier (>0) without an explicit ordering edge
 *   (ambiguous consumer order), and rejects contradictory/cyclic `before`/`after` constraints.
 */
export function compose(
  plugins: readonly ComposeInputItem[],
  opts: ComposeOptions = {},
): Plugin[] {
  const flat = flattenPlugins(plugins);
  if (flat.length === 0) return [];

  const byName = new Map<string, { readonly plugin: Plugin; readonly index: number; readonly tier: number }>();
  for (let i = 0; i < flat.length; i += 1) {
    const p = flat[i]!;
    const name = String(p.name);
    if (byName.has(name)) {
      throw new ComposeOrderError(`compose: duplicate plugin "${name}"`);
    }
    const explicitTier = opts.constraints?.[name]?.tier;
    const tier = explicitTier ?? DEFAULT_CONSUMER_TIERS[name] ?? 0;
    if (!Number.isInteger(tier) || tier < 0) {
      throw new ComposeOrderError(`compose: invalid tier ${String(tier)} for plugin "${name}"`);
    }
    byName.set(name, { plugin: p, index: i, tier });
  }

  // Build directed edges: u -> v means u must be installed before v.
  const edges = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const name of byName.keys()) {
    edges.set(name, new Set());
    inDegree.set(name, 0);
  }

  const addEdge = (from: string, to: string): void => {
    if (from === to) {
      throw new ComposeOrderError(`compose: plugin "${from}" cannot depend on itself`);
    }
    if (!byName.has(from) || !byName.has(to)) return;
    const set = edges.get(from)!;
    if (!set.has(to)) {
      set.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  };

  // Apply explicit constraints first so we know which same-tier consumer pairs have explicit edges.
  const explicitPairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}\0${b}` : `${b}\0${a}`);

  if (opts.constraints !== undefined) {
    for (const [name, constraint] of Object.entries(opts.constraints)) {
      if (!byName.has(name)) continue;
      for (const dep of constraint.after ?? []) {
        if (byName.has(dep)) {
          addEdge(dep, name);
          explicitPairs.add(pairKey(dep, name));
        }
      }
      for (const target of constraint.before ?? []) {
        if (byName.has(target)) {
          addEdge(name, target);
          explicitPairs.add(pairKey(name, target));
        }
      }
    }
  }

  // Group by tier and check ambiguous consumer tiers (> 0).
  const tiers = new Map<number, Array<{ readonly name: string; readonly index: number }>>();
  for (const [name, entry] of byName) {
    const list = tiers.get(entry.tier) ?? [];
    list.push({ name, index: entry.index });
    tiers.set(entry.tier, list);
  }

  const sortedTierNumbers = [...tiers.keys()].sort((a, b) => a - b);

  // Ambiguity check: two distinct consumers in the same consumer tier (>0) without an explicit ordering edge.
  for (const tierNum of sortedTierNumbers) {
    if (tierNum === 0) continue;
    const group = tiers.get(tierNum)!;
    if (group.length > 1) {
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < group.length; j += 1) {
          const a = group[i]!.name;
          const b = group[j]!.name;
          if (!explicitPairs.has(pairKey(a, b))) {
            throw new ComposeOrderError(
              `compose: ambiguous consumer order between "${a}" and "${b}" in consumer tier ${String(tierNum)}; specify explicit before/after constraints`,
            );
          }
        }
      }
    }
  }

  // Tier ordering edges: every plugin in lower tier must precede every plugin in higher tier.
  for (let t = 0; t < sortedTierNumbers.length - 1; t += 1) {
    const lower = tiers.get(sortedTierNumbers[t]!)!;
    const higher = tiers.get(sortedTierNumbers[t + 1]!)!;
    for (const u of lower) {
      for (const v of higher) {
        addEdge(u.name, v.name);
      }
    }
  }

  // Preserve exact producer order within tier 0 when no explicit constraint overrides it.
  const producers = (tiers.get(0) ?? []).sort((a, b) => a.index - b.index);
  for (let i = 0; i < producers.length - 1; i += 1) {
    const a = producers[i]!.name;
    const b = producers[i + 1]!.name;
    // If an explicit constraint reversed b -> a, respect it instead of introducing a cycle.
    if (!edges.get(b)!.has(a)) {
      addEdge(a, b);
    }
  }

  // Deterministic Kahn's topological sort breaking ties by (tier, original index).
  const ready: string[] = [];
  for (const [name, deg] of inDegree) {
    if (deg === 0) ready.push(name);
  }
  const sortReady = () => {
    ready.sort((a, b) => {
      const ea = byName.get(a)!;
      const eb = byName.get(b)!;
      return ea.tier !== eb.tier ? ea.tier - eb.tier : ea.index - eb.index;
    });
  };
  sortReady();

  const ordered: Plugin[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(byName.get(current)!.plugin);
    for (const next of edges.get(current)!) {
      const deg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        sortReady();
      }
    }
  }

  if (ordered.length !== byName.size) {
    const stuck = [...byName.keys()].filter((name) => (inDegree.get(name) ?? 0) > 0);
    throw new ComposeOrderError(
      `compose: cyclic or conflicting plugin ordering involving: ${stuck.join(", ")}`,
    );
  }

  return ordered;
}
