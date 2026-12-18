/**
 * Pure Kimi Critical-Path Method (CPM) math, ProgressTree bounding, and
 * audience-aware redaction helpers.
 *
 * Zero Zod, zero React, zero DB dependencies — safe for both server slices and
 * lightweight zero-Zod CLI/adapter fast paths.
 */

export const PROGRESS_NODE_STATES = [
  "done",
  "active",
  "waiting",
  "blocked",
  "failed",
  "skipped",
] as const;
export type ProgressNodeState = (typeof PROGRESS_NODE_STATES)[number];

export const PROGRESS_UNITS = [
  "rounds",
  "turns",
  "steps",
  "items",
  "lower-bound",
] as const;
export type ProgressUnit = (typeof PROGRESS_UNITS)[number];

export const KIMI_COVERAGE_MODES = [
  "exact",
  "full",
  "turn-fallback",
  "turn-only",
  "partial",
  "lower-bound",
  "none",
] as const;
export type KimiSegmentCoverage = (typeof KIMI_COVERAGE_MODES)[number];

export const ESTIMATE_SOURCES = ["plan", "history"] as const;
export type EstimateSource = (typeof ESTIMATE_SOURCES)[number];

export const MAX_PROGRESS_DEPTH = 3;
export const MAX_PROGRESS_NODES_OWNER = 24;
export const MAX_PROGRESS_NODES_MODEL = 12;

export interface ProgressNode {
  readonly id: string;
  readonly title: string;
  /** Optional 1-word ultra-short badge (<=16 chars) for compact progress bars. */
  readonly badge?: string;
  readonly state: ProgressNodeState;
  readonly done?: number;
  readonly total?: number;
  readonly critical?: boolean;
  readonly rounds?: number;
  readonly toolCalls?: number;
  readonly estimatedCalls?: number;
  readonly estimatedRounds?: number;
  readonly estimateSource?: EstimateSource;
  readonly activeTool?: string;
  readonly owner?: string;
  readonly children?: readonly ProgressNode[];
}

export interface ProgressBottleneck {
  readonly id: string;
  readonly title: string;
  readonly owner?: string;
}

export interface ProgressSummary {
  readonly unit: ProgressUnit;
  readonly criticalSteps: number;
  readonly totalWork: number;
  readonly parallelism: number | null;
  readonly toolCalls?: number;
  readonly estimatedCalls?: number;
  readonly estimatedRounds?: number;
  readonly estimateSource?: EstimateSource;
  readonly done?: number;
  readonly total?: number;
  /** Optional bounded completion ratio (0..1) for producers without done/total counts. */
  readonly fraction?: number;
  readonly bottleneck?: ProgressBottleneck;
  readonly tree: readonly ProgressNode[];
}

export interface ForecastPrefill {
  readonly actual: number;
  readonly estimate: number;
  /** Strictly in [0, 1); equals 1 ONLY when `done === true`. */
  readonly ratio: number;
  readonly overrun: boolean;
}

/**
 * Compute fact-vs-forecast prefill ratio with the strict hold-last-step rule:
 *   ratio = done ? 1 : min(max(0, estimate - 1), max(0, actual)) / estimate
 *
 * Returns `null` when no valid positive estimate exists (never invents a percentage).
 */
export function computeForecastPrefill(params: {
  readonly actual: number;
  readonly estimate?: number;
  readonly done: boolean;
}): ForecastPrefill | null {
  const { estimate, done } = params;
  if (estimate === undefined || !Number.isFinite(estimate) || estimate <= 0) {
    return null;
  }
  const actual = Math.max(0, Number.isFinite(params.actual) ? params.actual : 0);
  const overrun = actual > estimate;
  if (done) {
    return { actual, estimate, ratio: 1, overrun };
  }
  const effective = Math.min(Math.max(0, estimate - 1), actual);
  return {
    actual,
    estimate,
    ratio: effective / estimate,
    overrun,
  };
}

/** Compute positive integer median from historical completed samples, or undefined when empty. */
export function medianPositiveInt(samples: readonly number[]): number | undefined {
  const valid = samples
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (valid.length === 0) return undefined;
  const mid = Math.floor(valid.length / 2);
  const raw =
    valid.length % 2 === 1 ? valid[mid]! : (valid[mid - 1]! + valid[mid]!) / 2;
  const rounded = Math.round(raw);
  return rounded > 0 ? rounded : undefined;
}

export interface KimiSegmentInput {
  readonly id: string;
  readonly title?: string;
  readonly owner?: string;
  readonly state?: ProgressNodeState;
  readonly predecessors?: readonly string[];
  /** Exact agent tool-call rounds (preferred unit). */
  readonly rounds?: number;
  /** Conversation/model turns (homogeneous fallback when any branch lacks exact rounds). */
  readonly turns?: number;
  /** Discrete workflow/pipeline steps when using `preferredUnit: "steps"`. */
  readonly steps?: number;
  /** Checklist/plan items when using `preferredUnit: "items"`. */
  readonly items?: number;
  /** Total tool calls observed in this segment. */
  readonly toolCalls?: number;
  /** Coverage of this segment's realized metrics (matches swarm metrics semantics). */
  readonly coverage?: KimiSegmentCoverage;
}

export interface KimiCpmOptions {
  /** Override homogeneous unit for non-agent DAGs (`"steps"` or `"items"`). */
  readonly preferredUnit?: "rounds" | "turns" | "steps" | "items";
}

export interface KimiCpmResult {
  readonly unit: ProgressUnit;
  readonly coverage: "exact" | "turn-fallback" | "lower-bound" | "none";
  /** C = E(sink): longest weighted path through the DAG. */
  readonly criticalSteps: number;
  /** W = Σ w(v): total homogeneous work across all included segments. */
  readonly totalWork: number;
  /** P = W / C when C > 0 and coverage is not `lower-bound`; otherwise `null`. */
  readonly parallelism: number | null;
  /** Sum of `toolCalls` across included segments. */
  readonly toolCalls: number;
  readonly earliestStart: ReadonlyMap<string, number>;
  readonly earliestFinish: ReadonlyMap<string, number>;
  readonly reverseDist: ReadonlyMap<string, number>;
  readonly slack: ReadonlyMap<string, number>;
  readonly criticalSegments: readonly string[];
  readonly criticalSet: ReadonlySet<string>;
  readonly tiedPaths: readonly (readonly string[])[];
  readonly bottlenecks: readonly ProgressBottleneck[];
}

const BOTTLENECK_STATE_PRIORITY: Readonly<Record<ProgressNodeState, number>> = {
  blocked: 0,
  waiting: 1,
  active: 2,
  failed: 3,
  done: 4,
  skipped: 5,
};

/**
 * Pure exact Kimi-style Critical Path Method (CPM) over an execution DAG:
 *   E(v) = w(v) + max{ E(u) | u -> v }
 *   C = E(sink)
 *   W = Σ w(v)
 *   P = W / C (when C > 0 and coverage != "lower-bound")
 *   R(v) = w(v) + max{ R(x) | v -> x }
 *   slack(v) = C - (E(v) + R(v) - w(v))
 *
 * Enforces the homogeneous-unit rule: if ANY included branch lacks exact rounds,
 * recomputes the ENTIRE DAG in `turns`; if any branch has `none` or `lower-bound`
 * coverage, reports `unit: "lower-bound"` and `parallelism: null` (never mixes units).
 */
export function computeKimiCpm(
  segments: readonly KimiSegmentInput[],
  opts: KimiCpmOptions = {},
): KimiCpmResult {
  if (segments.length === 0) {
    return {
      unit: opts.preferredUnit ?? "rounds",
      coverage: "none",
      criticalSteps: 0,
      totalWork: 0,
      parallelism: null,
      toolCalls: 0,
      earliestStart: new Map(),
      earliestFinish: new Map(),
      reverseDist: new Map(),
      slack: new Map(),
      criticalSegments: [],
      criticalSet: new Set(),
      tiedPaths: [],
      bottlenecks: [],
    };
  }

  // Homogeneous unit check across ALL included segments (zero mixed-unit sums!)
  let hasLowerBound = false;
  let hasTurnFallback = false;
  for (const s of segments) {
    if (s.coverage === "none" || s.coverage === "lower-bound") {
      hasLowerBound = true;
    } else if (
      s.coverage === "turn-only" ||
      s.coverage === "turn-fallback" ||
      s.coverage === "partial"
    ) {
      hasTurnFallback = true;
    } else if (
      opts.preferredUnit === undefined &&
      s.rounds === undefined &&
      s.turns !== undefined
    ) {
      hasTurnFallback = true;
    }
  }

  let coverage: KimiCpmResult["coverage"];
  let unit: ProgressUnit;

  if (hasLowerBound) {
    coverage = "lower-bound";
    unit = "lower-bound";
  } else if (opts.preferredUnit === "steps" || opts.preferredUnit === "items") {
    coverage = "exact";
    unit = opts.preferredUnit;
  } else if (opts.preferredUnit === "turns" || hasTurnFallback) {
    coverage = "turn-fallback";
    unit = "turns";
  } else {
    coverage = "exact";
    unit = "rounds";
  }

  const weightOf = (s: KimiSegmentInput): number => {
    switch (unit) {
      case "rounds":
        return Math.max(0, s.rounds ?? 0);
      case "turns":
        return Math.max(0, s.turns ?? 0);
      case "steps":
        return Math.max(0, s.steps ?? s.rounds ?? s.turns ?? 0);
      case "items":
        return Math.max(0, s.items ?? s.steps ?? 0);
      case "lower-bound":
        return Math.max(0, s.turns ?? s.rounds ?? s.steps ?? s.items ?? 0);
    }
  };

  // Deduplicate by id (last wins if caller passed duplicates) and build adjacency.
  const byId = new Map<string, KimiSegmentInput>();
  for (const s of segments) {
    byId.set(s.id, s);
  }
  const uniqueSegments = [...byId.values()];
  const inDeg = new Map<string, number>();
  const succs = new Map<string, string[]>();
  const validPreds = new Map<string, string[]>();

  for (const s of uniqueSegments) {
    inDeg.set(s.id, 0);
    succs.set(s.id, []);
    validPreds.set(s.id, []);
  }

  for (const s of uniqueSegments) {
    const seenPred = new Set<string>();
    for (const p of s.predecessors ?? []) {
      if (p === s.id || !byId.has(p) || seenPred.has(p)) continue;
      seenPred.add(p);
      validPreds.get(s.id)!.push(p);
      succs.get(p)!.push(s.id);
      inDeg.set(s.id, (inDeg.get(s.id) ?? 0) + 1);
    }
  }

  // Deterministic Kahn's topological sort (tie-broken by lexicographic id).
  const queue: string[] = [];
  for (const s of uniqueSegments) {
    if ((inDeg.get(s.id) ?? 0) === 0) queue.push(s.id);
  }
  queue.sort();
  const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    for (const v of succs.get(u) ?? []) {
      const nd = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nd);
      if (nd === 0) {
        queue.push(v);
        queue.sort();
      }
    }
  }
  if (topo.length < uniqueSegments.length) {
    const inTopo = new Set(topo);
    for (const s of [...uniqueSegments].sort((a, b) => a.id.localeCompare(b.id))) {
      if (!inTopo.has(s.id)) topo.push(s.id);
    }
  }

  // Forward pass: E(v) = w(v) + max{ E(u) | u -> v }
  const earliestStart = new Map<string, number>();
  const earliestFinish = new Map<string, number>();
  let C = 0;
  let W = 0;
  let toolCalls = 0;

  for (const id of topo) {
    const s = byId.get(id)!;
    const w = weightOf(s);
    W += w;
    toolCalls += Math.max(0, s.toolCalls ?? 0);
    let maxPred = 0;
    for (const p of validPreds.get(id) ?? []) {
      maxPred = Math.max(maxPred, earliestFinish.get(p) ?? 0);
    }
    const ef = maxPred + w;
    earliestStart.set(id, maxPred);
    earliestFinish.set(id, ef);
    if (ef > C) C = ef;
  }

  // Reverse pass: R(v) = w(v) + max{ R(x) | v -> x }
  const reverseDist = new Map<string, number>();
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const id = topo[i]!;
    const s = byId.get(id)!;
    const w = weightOf(s);
    let maxSucc = 0;
    for (const x of succs.get(id) ?? []) {
      maxSucc = Math.max(maxSucc, reverseDist.get(x) ?? 0);
    }
    reverseDist.set(id, w + maxSucc);
  }

  // Slack: slack(v) = C - (E(v) + R(v) - w(v))
  const slack = new Map<string, number>();
  for (const id of topo) {
    const s = byId.get(id)!;
    const w = weightOf(s);
    const ef = earliestFinish.get(id) ?? 0;
    const rd = reverseDist.get(id) ?? 0;
    slack.set(id, Math.max(0, C - (ef + rd - w)));
  }

  // Extract zero-slack critical paths (bounded to 8 tied paths).
  const tiedPaths: string[][] = [];
  if (C > 0) {
    const roots = topo.filter(
      (id) => (validPreds.get(id)?.length ?? 0) === 0 && (slack.get(id) ?? 1) === 0,
    );
    const MAX_PATHS = 8;
    const dfs = (id: string, path: string[]) => {
      if (tiedPaths.length >= MAX_PATHS) return;
      const nexts = (succs.get(id) ?? []).filter(
        (x) =>
          (slack.get(x) ?? 1) === 0 &&
          (earliestFinish.get(id) ?? 0) === (earliestStart.get(x) ?? -1),
      );
      if (nexts.length === 0) {
        if ((earliestFinish.get(id) ?? 0) === C) {
          tiedPaths.push([...path]);
        }
        return;
      }
      for (const x of nexts) {
        path.push(x);
        dfs(x, path);
        path.pop();
      }
    };
    for (const r of roots) {
      dfs(r, [r]);
    }
  }

  const criticalSegments = tiedPaths[0] ?? [];
  const criticalSet = new Set<string>();
  for (const path of tiedPaths) {
    for (const id of path) criticalSet.add(id);
  }

  // Identify critical-path bottlenecks: blocked/waiting/active nodes with zero slack.
  const bottleneckCandidates = uniqueSegments
    .filter((s) => {
      const st = s.state;
      if (st !== "blocked" && st !== "waiting" && st !== "active") return false;
      if (C > 0) return (slack.get(s.id) ?? 1) === 0;
      return true;
    })
    .sort((a, b) => {
      const pa = BOTTLENECK_STATE_PRIORITY[a.state ?? "active"];
      const pb = BOTTLENECK_STATE_PRIORITY[b.state ?? "active"];
      if (pa !== pb) return pa - pb;
      return weightOf(b) - weightOf(a) || a.id.localeCompare(b.id);
    })
    .map<ProgressBottleneck>((s) => ({
      id: s.id,
      title: s.title ?? s.id,
      ...(s.owner === undefined ? {} : { owner: s.owner }),
    }));

  const parallelism =
    C > 0 && coverage !== "lower-bound" ? Number((W / C).toFixed(2)) : null;

  return {
    unit,
    coverage,
    criticalSteps: C,
    totalWork: W,
    parallelism,
    toolCalls,
    earliestStart,
    earliestFinish,
    reverseDist,
    slack,
    criticalSegments,
    criticalSet,
    tiedPaths,
    bottlenecks: bottleneckCandidates,
  };
}

// ---------------------------------------------------------------------------
// Progress tree bounding & audience redaction
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const UNSAFE_PROGRESS_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// eslint-disable-next-line no-control-regex
const ANSI_PROGRESS_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const SAFE_TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,31}$/;

function sanitizeText(raw: string, maxLen: number): string {
  const cleaned = raw
    .replace(ANSI_PROGRESS_RE, "")
    .replace(UNSAFE_PROGRESS_TEXT_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Sanitize `activeTool` for model audience: strips raw paths, arguments, URLs,
 * and untrusted free text, keeping only a clean tool identifier (e.g. `edit_file`, `bash`, `mcp.read`).
 */
export function sanitizeToolLabelForModel(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .replace(ANSI_PROGRESS_RE, "")
    .replace(UNSAFE_PROGRESS_TEXT_RE, " ")
    .trim();
  if (cleaned.length === 0) return undefined;
  // Take first token before whitespace or opening paren (strips shell args/paths like `bash rm -rf /tmp`).
  const firstToken = cleaned.split(/[\s(]/)[0] ?? "";
  // Reject tokens containing filesystem path separators or URL schemes.
  if (firstToken.includes("/") || firstToken.includes("\\") || firstToken.includes("://")) {
    return undefined;
  }
  return SAFE_TOOL_NAME_RE.test(firstToken) ? firstToken : undefined;
}

function sanitizePositiveInt(val: number | undefined): number | undefined {
  if (val === undefined || !Number.isFinite(val)) return undefined;
  const n = Math.trunc(val);
  return n > 0 ? n : undefined;
}

/**
 * Bound a `ProgressNode[]` tree to at most `maxDepth` levels (1-indexed, default 3)
 * and `maxNodes` total nodes (default 24), preserving critical and active nodes first.
 */
export function boundProgressTree(
  nodes: readonly ProgressNode[],
  opts: {
    readonly maxDepth?: number;
    readonly maxNodes?: number;
    readonly mode?: "owner" | "model";
  } = {},
): ProgressNode[] {
  const maxDepth = Math.max(1, opts.maxDepth ?? MAX_PROGRESS_DEPTH);
  const maxNodes = Math.max(0, opts.maxNodes ?? MAX_PROGRESS_NODES_OWNER);
  const mode = opts.mode ?? "owner";
  let remaining = maxNodes;

  const walk = (list: readonly ProgressNode[], depth: number): ProgressNode[] => {
    if (remaining <= 0 || depth > maxDepth) return [];
    const out: ProgressNode[] = [];
    for (const node of list) {
      if (remaining <= 0) break;
      remaining -= 1;
      const title = sanitizeText(node.title, mode === "model" ? 64 : 120);
      const badge = node.badge !== undefined ? sanitizeText(node.badge, 16) : undefined;
      const activeTool =
        mode === "model"
          ? sanitizeToolLabelForModel(node.activeTool)
          : node.activeTool !== undefined
            ? sanitizeText(node.activeTool, 64)
            : undefined;
      const owner = node.owner !== undefined ? sanitizeText(node.owner, 32) : undefined;
      const estimatedCalls = sanitizePositiveInt(node.estimatedCalls);
      const estimatedRounds = sanitizePositiveInt(node.estimatedRounds);
      const estimateSource =
        (estimatedCalls !== undefined || estimatedRounds !== undefined) &&
        (node.estimateSource === "plan" || node.estimateSource === "history")
          ? node.estimateSource
          : undefined;
      const children =
        depth < maxDepth && node.children !== undefined && node.children.length > 0 && remaining > 0
          ? walk(node.children, depth + 1)
          : undefined;
      out.push({
        id: node.id,
        title,
        ...(badge !== undefined && badge.length > 0 ? { badge } : {}),
        state: node.state,
        ...(node.done === undefined ? {} : { done: node.done }),
        ...(node.total === undefined ? {} : { total: node.total }),
        ...(node.critical === true ? { critical: true } : {}),
        ...(node.rounds === undefined ? {} : { rounds: node.rounds }),
        ...(node.toolCalls === undefined ? {} : { toolCalls: node.toolCalls }),
        ...(estimatedCalls === undefined ? {} : { estimatedCalls }),
        ...(estimatedRounds === undefined ? {} : { estimatedRounds }),
        ...(estimateSource === undefined ? {} : { estimateSource }),
        ...(activeTool === undefined ? {} : { activeTool }),
        ...(owner === undefined ? {} : { owner }),
        ...(children !== undefined && children.length > 0 ? { children } : {}),
      });
    }
    return out;
  };

  return walk(nodes, 1);
}

/**
 * Enforce audience redaction on `ProgressSummary` centrally in the surface engine:
 * - `publicLine`: drop `tree`, `bottleneck`, and `activeTool` — keep only safe numeric aggregates.
 * - `model`: strip untrusted paths/raw strings from `activeTool`, bound `tree` to <=12 nodes & <=3 depth,
 *   keeping safe positive integer estimates.
 * - `owner` / `delegate`: full bounded `tree` (<=24 nodes, <=3 depth) with control/bidi chars stripped.
 */
export function redactProgressForAudience(
  progress: ProgressSummary,
  audience: "owner" | "delegate" | "model" | "publicLine",
): ProgressSummary {
  const estimatedCalls = sanitizePositiveInt(progress.estimatedCalls);
  const estimatedRounds = sanitizePositiveInt(progress.estimatedRounds);
  const estimateSource =
    (estimatedCalls !== undefined || estimatedRounds !== undefined) &&
    (progress.estimateSource === "plan" || progress.estimateSource === "history")
      ? progress.estimateSource
      : undefined;

  if (audience === "publicLine") {
    return {
      unit: progress.unit,
      criticalSteps: progress.criticalSteps,
      totalWork: progress.totalWork,
      parallelism: progress.parallelism,
      ...(progress.toolCalls === undefined ? {} : { toolCalls: progress.toolCalls }),
      ...(estimatedCalls === undefined ? {} : { estimatedCalls }),
      ...(estimatedRounds === undefined ? {} : { estimatedRounds }),
      ...(estimateSource === undefined ? {} : { estimateSource }),
      ...(progress.done === undefined ? {} : { done: progress.done }),
      ...(progress.total === undefined ? {} : { total: progress.total }),
      ...(progress.fraction === undefined ? {} : { fraction: progress.fraction }),
      tree: [],
    };
  }

  const isModel = audience === "model";
  const bottleneck =
    progress.bottleneck === undefined
      ? undefined
      : {
          id: progress.bottleneck.id,
          title: sanitizeText(progress.bottleneck.title, isModel ? 64 : 120),
          ...(progress.bottleneck.owner === undefined
            ? {}
            : { owner: sanitizeText(progress.bottleneck.owner, 32) }),
        };

  return {
    unit: progress.unit,
    criticalSteps: progress.criticalSteps,
    totalWork: progress.totalWork,
    parallelism: progress.parallelism,
    ...(progress.toolCalls === undefined ? {} : { toolCalls: progress.toolCalls }),
    ...(estimatedCalls === undefined ? {} : { estimatedCalls }),
    ...(estimatedRounds === undefined ? {} : { estimatedRounds }),
    ...(estimateSource === undefined ? {} : { estimateSource }),
    ...(progress.done === undefined ? {} : { done: progress.done }),
    ...(progress.total === undefined ? {} : { total: progress.total }),
    ...(progress.fraction === undefined ? {} : { fraction: progress.fraction }),
    ...(bottleneck === undefined ? {} : { bottleneck }),
    tree: boundProgressTree(progress.tree, {
      maxDepth: MAX_PROGRESS_DEPTH,
      maxNodes: isModel ? MAX_PROGRESS_NODES_MODEL : MAX_PROGRESS_NODES_OWNER,
      mode: isModel ? "model" : "owner",
    }),
  };
}
