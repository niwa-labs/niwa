import { describe, expect, test } from "bun:test";

import { grant, principalOf } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { connect, connectAsOwner, createNiwa, tempHome, testClock } from "@niwa-labs/testing";

import {
  BUILTIN_VIEW_IDS,
  BUILTIN_VIEWS,
  computeForecastPrefill,
  computeKimiCpm,
  defineSlice,
  defineSource,
  displayWidth,
  encodeAgentCompact,
  encodeProgressHuman,
  GLANCE_SLICE,
  medianPositiveInt,
  redactProgressForAudience,
  SURFACE_READ_ACTION,
  SURFACE_SOURCE,
  surfaces,
  target,
  type GlanceDoc,
  type ProgressNode,
  type ProgressSummary,
} from "../src/index.ts";

describe("computeKimiCpm (homogeneous-unit Kimi CPM)", () => {
  test("computes E(v), C, W, P, slack, critical path, and bottleneck on a diamond DAG", () => {
    // A(2) -> B(6, active) -> D(2)  [critical path: 2 + 6 + 2 = 10]
    // A(2) -> C(3, done)   -> D(2)  [non-critical: slack = 3]
    const res = computeKimiCpm([
      { id: "a", title: "Plan", state: "done", rounds: 2, toolCalls: 5, coverage: "exact" },
      { id: "b", title: "Backend", owner: "worker-1", state: "active", predecessors: ["a"], rounds: 6, toolCalls: 18, coverage: "exact" },
      { id: "c", title: "Docs", owner: "worker-2", state: "done", predecessors: ["a"], rounds: 3, toolCalls: 7, coverage: "exact" },
      { id: "d", title: "Verify", state: "waiting", predecessors: ["b", "c"], rounds: 2, toolCalls: 4, coverage: "exact" },
    ]);

    expect(res.unit).toBe("rounds");
    expect(res.coverage).toBe("exact");
    expect(res.criticalSteps).toBe(10); // C = 2 + 6 + 2
    expect(res.totalWork).toBe(13); // W = 2 + 6 + 3 + 2
    expect(res.parallelism).toBe(1.3); // P = 13 / 10 = 1.3
    expect(res.toolCalls).toBe(34);
    expect(res.slack.get("a")).toBe(0);
    expect(res.slack.get("b")).toBe(0);
    expect(res.slack.get("c")).toBe(3);
    expect(res.slack.get("d")).toBe(0);
    expect(res.criticalSegments).toEqual(["a", "b", "d"]);
    expect(res.criticalSet.has("b")).toBe(true);
    expect(res.criticalSet.has("c")).toBe(false);
    // Waiting has higher bottleneck priority than active on the zero-slack critical path
    expect(res.bottlenecks[0]).toEqual({ id: "d", title: "Verify" });
    expect(res.bottlenecks[1]).toEqual({ id: "b", title: "Backend", owner: "worker-1" });
  });

  test("enforces homogeneous-unit fallback: rounds -> turns -> lower-bound (never mixes units)", () => {
    // One branch is turn-only -> ENTIRE DAG recomputed in turns!
    const turnFallback = computeKimiCpm([
      { id: "a", rounds: 10, turns: 2, coverage: "exact" },
      { id: "b", predecessors: ["a"], rounds: 0, turns: 4, coverage: "turn-only" },
    ]);
    expect(turnFallback.unit).toBe("turns");
    expect(turnFallback.coverage).toBe("turn-fallback");
    expect(turnFallback.criticalSteps).toBe(6); // 2 + 4 turns (NOT 10 + 4!)
    expect(turnFallback.totalWork).toBe(6);
    expect(turnFallback.parallelism).toBe(1);

    // One branch has coverage "lower-bound" -> unit is lower-bound and parallelism is null!
    const lb = computeKimiCpm([
      { id: "a", rounds: 5, turns: 2, coverage: "exact" },
      { id: "b", rounds: 3, turns: 1, coverage: "lower-bound" },
    ]);
    expect(lb.unit).toBe("lower-bound");
    expect(lb.coverage).toBe("lower-bound");
    expect(lb.parallelism).toBeNull();
  });

  test("supports discrete steps and items preferredUnit modes", () => {
    const plan = computeKimiCpm(
      [
        { id: "p1", items: 3, state: "done" },
        { id: "p2", items: 4, state: "active" },
      ],
      { preferredUnit: "items" },
    );
    expect(plan.unit).toBe("items");
    expect(plan.criticalSteps).toBe(4);
    expect(plan.totalWork).toBe(7);
    expect(plan.parallelism).toBe(1.75);
  });
});

describe("progress view, audience redaction, and human vs agent compact encoders", () => {
  const richProgress: ProgressSummary = {
    unit: "rounds",
    criticalSteps: 14,
    totalWork: 38,
    parallelism: 2.71,
    toolCalls: 94,
    done: 3,
    total: 5,
    bottleneck: { id: "auth-impl", title: "Implement auth middleware", owner: "worker-2" },
    tree: [
      {
        id: "phase-1",
        title: "Phase 1: Core contracts",
        state: "done",
        done: 4,
        total: 4,
        critical: true,
        rounds: 4,
        toolCalls: 18,
      },
      {
        id: "phase-2",
        title: "Phase 2: Implementation",
        state: "active",
        critical: true,
        rounds: 10,
        toolCalls: 76,
        children: [
          {
            id: "auth-impl",
            title: "Implement auth middleware",
            state: "active",
            critical: true,
            rounds: 6,
            toolCalls: 42,
            activeTool: "edit_file /secret/private/path.ts",
            owner: "worker-2",
          },
          {
            id: "ui-polish",
            title: "Polish UI components",
            state: "active",
            rounds: 4,
            toolCalls: 22,
            activeTool: "bash",
            owner: "worker-3",
          },
          {
            id: "review-gate",
            title: "Final review gate",
            state: "waiting",
            done: 1,
            total: 3,
            owner: "verifier",
          },
        ],
      },
    ],
  };

  const progressDoc: GlanceDoc = {
    view: "progress",
    audience: "owner",
    scope: { kind: "project", root: "repo-7", rootName: "niwa", branch: "feat/surfaces" },
    asOf: 1_700_000_000_000,
    sections: [
      {
        id: "active",
        title: "Active progress",
        status: "fresh",
        observedAt: 1_700_000_000_000,
        total: 1,
        items: [
          {
            id: "mission/m-42",
            subject: { kind: "mission", id: "m-42" },
            severity: "act",
            short: "Surfaces v1",
            title: "Surfaces v1 release mission",
            origin: "system",
            measures: [],
            open: target.entity("mission", "m-42"),
            commands: [],
            progress: richProgress,
          },
        ],
      },
    ],
  };

  test("progress built-in view selects all expected active work slices", () => {
    expect(BUILTIN_VIEW_IDS).toContain("progress");
    const select = BUILTIN_VIEWS.progress.sections[0]!.select;
    for (const expected of [
      "swarm.missions",
      "workflows.runs",
      "pstack.runs",
      "mcode-stack.reviews",
      "sessions.tree",
      "sessions.running",
      "plan.active",
    ]) {
      expect(select).toContain(expected);
    }
    expect(select).not.toContain("continuity.streams");
    expect(BUILTIN_VIEWS.progress.sections).toMatchObject([
      { id: "active", title: "Active execution", maxItems: 12 },
      { id: "streams", title: "Workstreams", maxItems: 6, select: ["continuity.streams"] },
    ]);
  });

  test("encodeProgressHuman renders ASCII tree, bounded bars ONLY when bounded, Kimi header, bottleneck, and live unbounded activity", () => {
    const out = encodeProgressHuman(progressDoc, { ansi: false, width: 100 });
    expect(out).toContain("C=14 rounds · W=38 · P=2.71× · 94 calls");
    expect(out).toContain("bottleneck: Implement auth middleware (@worker-2)");
    expect(out).toContain("[######----] 3/5"); // Bounded mission header
    expect(out).toContain("[##########] 4/4"); // Bounded phase-1 node
    expect(out).toContain("├─ ");
    expect(out).toContain("└─ ");
    // Unbounded active branch shows live activity WITHOUT fake [###---] bar!
    const authLine = out.split("\n").find((l) => l.includes("Implement auth middleware") && l.includes("42 calls"))!;
    expect(authLine).toBeDefined();
    expect(authLine).toContain("* Implement auth middleware");
    expect(authLine).toContain("active");
    expect(authLine).toContain("6r");
    expect(authLine).toContain("42 calls");
    expect(authLine).not.toMatch(/\[[#-]{10}\]/);

    // Every line obeys width budget
    const narrow = encodeProgressHuman(progressDoc, { ansi: false, width: 48 });
    for (const line of narrow.split("\n")) {
      expect(displayWidth(line)).toBeLessThanOrEqual(48);
    }
  });

  test("encodeAgentCompact emits zero ASCII art/bars/box-drawing/ANSI and is much smaller than human ASCII", () => {
    const human = encodeProgressHuman(progressDoc, { ansi: false });
    const compact = encodeAgentCompact(progressDoc);

    expect(compact).not.toMatch(/\[[#-]+/);
    expect(compact).not.toMatch(/[├─└│]/);
    expect(compact).not.toContain("\x1b[");
    expect(compact).toContain("view=progress");
    expect(compact).toContain("C=14");
    expect(compact).toContain("W=38");
    expect(compact).toContain("P=2.71");
    expect(compact).toContain("calls=94");
    expect(compact).toContain("bn=auth-impl@worker-2");
    expect(compact).toContain("*auth-impl:run(42c):edit_file");
    expect(compact).not.toContain("/secret/private/path.ts");

    // Compact representation is significantly smaller than human ASCII
    expect(compact.length).toBeLessThan(human.length * 0.5);

    // On a realistic multi-branch 16-node tree with ANSI, compact output is >=5x smaller than human ASCII!
    const largeTree: ProgressNode[] = Array.from({ length: 4 }, (_, pIdx) => ({
      id: `phase-${pIdx}`,
      title: `Phase ${pIdx}: Parallel execution stage`,
      state: pIdx < 2 ? "done" : "active",
      done: pIdx < 2 ? 3 : 1,
      total: 3,
      critical: pIdx === 2,
      rounds: 6,
      toolCalls: 25,
      children: Array.from({ length: 3 }, (_, tIdx) => ({
        id: `p${pIdx}-t${tIdx}`,
        title: `Task ${pIdx}.${tIdx}: Implement component and tests`,
        state: pIdx < 2 || tIdx === 0 ? "done" : "active",
        critical: pIdx === 2 && tIdx === 1,
        rounds: 4,
        toolCalls: 14,
        activeTool: pIdx >= 2 && tIdx > 0 ? "edit_file" : undefined,
        owner: `worker-${tIdx + 1}`,
      })),
    }));
    const largeDoc: GlanceDoc = {
      ...progressDoc,
      sections: [
        {
          ...progressDoc.sections[0]!,
          items: [
            {
              ...progressDoc.sections[0]!.items[0]!,
              progress: { ...richProgress, tree: largeTree },
            },
          ],
        },
      ],
    };
    const largeHuman = encodeProgressHuman(largeDoc, { ansi: true });
    const largeCompact = encodeAgentCompact(largeDoc);
    expect(largeCompact.length * 5).toBeLessThan(largeHuman.length);
  });

  test("redactProgressForAudience enforces publicLine, model, and owner bounds", () => {
    // Build oversized tree (4 levels deep, 30 nodes)
    const manyNodes: ProgressNode[] = Array.from({ length: 28 }, (_, i) => ({
      id: `n-${i}`,
      title: `Node ${i}`,
      state: "active",
      activeTool: i === 0 ? "edit_file /private/secret/file.ts" : "read_file",
      children:
        i === 0
          ? [
              {
                id: "l2",
                title: "L2",
                state: "active",
                children: [
                  {
                    id: "l3",
                    title: "L3",
                    state: "active",
                    children: [{ id: "l4-too-deep", title: "L4", state: "active" }],
                  },
                ],
              },
            ]
          : undefined,
    }));
    const big: ProgressSummary = { ...richProgress, tree: manyNodes };

    const countNodes = (list: readonly ProgressNode[]): number =>
      list.reduce((sum, n) => sum + 1 + (n.children ? countNodes(n.children) : 0), 0);

    // publicLine: drops tree, bottleneck, and activeTool completely; keeps safe numeric aggregates
    const pub = redactProgressForAudience(big, "publicLine");
    expect(pub.tree).toEqual([]);
    expect(pub.bottleneck).toBeUndefined();
    expect(pub.criticalSteps).toBe(14);
    expect(pub.totalWork).toBe(38);
    expect(pub.parallelism).toBe(2.71);
    expect(pub.toolCalls).toBe(94);

    // model: <=12 nodes, <=3 depth, strips raw paths from activeTool!
    const mod = redactProgressForAudience(big, "model");
    expect(countNodes(mod.tree)).toBeLessThanOrEqual(12);
    expect(mod.tree[0]!.activeTool).toBe("edit_file");
    expect(JSON.stringify(mod)).not.toContain("/private/secret");
    expect(JSON.stringify(mod)).not.toContain("l4-too-deep");

    // owner: <=24 nodes, <=3 depth
    const own = redactProgressForAudience(big, "owner");
    expect(countNodes(own.tree)).toBeLessThanOrEqual(24);
    expect(JSON.stringify(own)).not.toContain("l4-too-deep");
  });

  test("surface.read enforces audience redaction on item.progress end-to-end", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);

    const p = plugin("mock-swarm", (api) => {
      const src = defineSource<string, { id: string }>({
        id: "mock.swarm.rows",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_p, at) => ({ rows: [{ id: "m-1" }], rev: "1", observedAt: at.at }),
        lookup: (_k, at) => ({ rows: [{ id: "m-1" }], rev: "1", observedAt: at.at }),
        visible: (_auth, r) => r,
      });
      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "swarm.missions",
          source: src,
          project: (r) => ({
            id: `mission/${r.id}`,
            subject: { kind: "mission", id: r.id },
            severity: "act",
            short: "Mission 1",
            title: "Mission 1",
            origin: "system",
            measures: [{ kind: "count", value: 2, label: "activeWorkers" }],
            open: target.entity("mission", r.id),
            commands: [],
            progress: richProgress,
          }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(p, surfaces({ coalesceMs: 0 }));
    await host.serve();
    const owner = await connectAsOwner(home.path);
    const modelTok = host.issueToken(principalOf("session", "s-agent"), {
      grant: grant(["surface.read"]),
    });
    const modelClient = await connect({ home: home.path, id: "s-agent", token: modelTok });

    try {
      const ownerRes = await owner.call(SURFACE_READ_ACTION, { view: "progress" });
      expect(ownerRes.state).toBe("ok");
      if (ownerRes.state === "ok") {
        const item = ownerRes.value.sections[0]!.items[0]!;
        expect(item.id).toBe("mission/m-1");
        expect(item.subject).toEqual({ kind: "mission", id: "m-1" });
        expect(item.measures).toEqual([{ kind: "count", value: 2, label: "activeWorkers" }]);
        expect(item.progress?.done).toBe(3);
        expect(item.progress?.total).toBe(5);
        expect(item.progress?.tree.length).toBeGreaterThan(0);
      }

      const pubRes = await owner.call(SURFACE_READ_ACTION, { view: "progress", audience: "publicLine" });
      expect(pubRes.state).toBe("ok");
      if (pubRes.state === "ok") {
        const pubItem = pubRes.value.sections[0]!.items[0]!;
        expect(pubItem.id).toBe("mission/m-1");
        expect(pubItem.subject).toEqual({ kind: "mission", id: "m-1" });
        expect(pubItem.measures).toEqual([{ kind: "count", value: 2, label: "activeWorkers" }]);
        const pr = pubItem.progress!;
        expect(pr.done).toBe(3);
        expect(pr.total).toBe(5);
        expect(pr.tree).toEqual([]);
        expect(pr.bottleneck).toBeUndefined();
        expect(pr.criticalSteps).toBe(14);
        expect(JSON.stringify(pubRes.value.sections[0]!.items[0])).not.toContain("/secret/private/path.ts");
      }

      const modelRes = await modelClient.call(SURFACE_READ_ACTION, { view: "progress" });
      expect(modelRes.state).toBe("ok");
      if (modelRes.state === "ok") {
        const serialized = JSON.stringify(modelRes.value);
        expect(serialized).not.toContain("/secret/private/path.ts");
        expect(serialized).toContain("edit_file");
      }
    } finally {
      await modelClient.close();
      await owner.close();
      await host.close();
    }
  });
});

describe("fact vs forecast prefill, hold-before-100%, overrun, and median helper (#558)", () => {
  test("computeForecastPrefill holds final step below 100% until done and flags overruns", () => {
    // No estimate -> null (never invent a percentage!)
    expect(computeForecastPrefill({ actual: 10, estimate: undefined, done: false })).toBeNull();
    expect(computeForecastPrefill({ actual: 10, estimate: 0, done: false })).toBeNull();

    // In-flight below estimate
    const mid = computeForecastPrefill({ actual: 12, estimate: 14, done: false })!;
    expect(mid.ratio).toBeCloseTo(12 / 14, 5);
    expect(mid.overrun).toBe(false);

    // In-flight AT estimate -> held strictly < 1 via min(estimate - 1, actual) / estimate!
    const atEst = computeForecastPrefill({ actual: 14, estimate: 14, done: false })!;
    expect(atEst.ratio).toBeCloseTo(13 / 14, 5);
    expect(atEst.ratio).toBeLessThan(1);
    expect(atEst.overrun).toBe(false);

    // In-flight OVERRUN -> held strictly < 1 and overrun=true!
    const over = computeForecastPrefill({ actual: 18, estimate: 14, done: false })!;
    expect(over.ratio).toBeCloseTo(13 / 14, 5);
    expect(over.ratio).toBeLessThan(1);
    expect(over.overrun).toBe(true);

    // Estimate=1 while active -> ratio=0 (strictly below 100% until done!)
    expect(computeForecastPrefill({ actual: 5, estimate: 1, done: false })!.ratio).toBe(0);

    // Done -> ratio=1
    const finished = computeForecastPrefill({ actual: 18, estimate: 14, done: true })!;
    expect(finished.ratio).toBe(1);
    expect(finished.overrun).toBe(true);

    // Median helper
    expect(medianPositiveInt([])).toBeUndefined();
    expect(medianPositiveInt([0, -5])).toBeUndefined();
    expect(medianPositiveInt([10, 20, 14])).toBe(14);
    expect(medianPositiveInt([10, 12, 16, 20])).toBe(14);
  });

  test("encodeProgressHuman & encodeAgentCompact distinguish solid # fact vs soft = prefill vs overrun and respect audience redaction", () => {
    const forecastSummary: ProgressSummary = {
      unit: "rounds",
      criticalSteps: 8,
      totalWork: 16,
      parallelism: 2,
      toolCalls: 30,
      estimatedCalls: 28,
      estimateSource: "history",
      tree: [
        {
          id: "bounded-done",
          title: "Bounded fact stage",
          state: "active",
          done: 2,
          total: 4,
        },
        {
          id: "in-flight-est",
          title: "Estimated in-flight branch",
          state: "active",
          critical: true,
          toolCalls: 12,
          estimatedCalls: 14,
          estimateSource: "plan",
          activeTool: "edit_file",
        },
        {
          id: "overrun-est",
          title: "Overrun branch",
          state: "active",
          toolCalls: 18,
          estimatedCalls: 14,
          estimateSource: "history",
          activeTool: "bash",
        },
        {
          id: "no-est",
          title: "Unestimated branch",
          state: "active",
          toolCalls: 7,
          activeTool: "read_file",
        },
      ],
    };

    const doc: GlanceDoc = {
      view: "progress",
      audience: "owner",
      scope: { kind: "global" },
      asOf: 1_700_000_000_000,
      sections: [
        {
          id: "active",
          title: "Active",
          status: "fresh",
          total: 1,
          items: [
            {
              id: "wf/run-1",
              subject: { kind: "run", id: "run-1" },
              severity: "info",
              short: "Release workflow",
              title: "Release workflow",
              origin: "system",
              measures: [],
              open: target.entity("run", "run-1"),
              commands: [],
              progress: forecastSummary,
            },
          ],
        },
      ],
    };

    const human = encodeProgressHuman(doc, { ansi: false });
    const lines = human.split("\n");

    // 1. Solid `#` for bounded fact stage
    expect(lines.find((l) => l.includes("Bounded fact stage"))).toContain("[#####-----] 2/4");

    // 2. Soft `=` for in-flight forecast prefill (NO `#`, NOT full `[==========]`)
    const inFlightLine = lines.find((l) => l.includes("Estimated in-flight branch"))!;
    expect(inFlightLine).toContain("[=========-]");
    expect(inFlightLine).toContain("~12/14 calls");
    expect(inFlightLine).not.toContain("#");

    // 3. Explicit overrun display `18/~14 calls` held strictly below full bar (never `[==========]` or `99%`!)
    const overrunLine = lines.find((l) => l.includes("Overrun branch"))!;
    expect(overrunLine).toContain("[=========-]");
    expect(overrunLine).toContain("18/~14 calls");
    expect(overrunLine).not.toContain("[==========]");
    expect(overrunLine).not.toContain("99%");

    // 4. Unestimated branch: NO bar and NO invented percentage!
    const noEstLine = lines.find((l) => l.includes("Unestimated branch"))!;
    expect(noEstLine).toContain("7 calls");
    expect(noEstLine).not.toMatch(/\[[#=-]{10}\]/);

    // 5. Agent compact: `~12/14c` and `18/~14c`, ZERO ASCII bars!
    const compact = encodeAgentCompact(doc);
    expect(compact).not.toMatch(/\[[#=-]+/);
    expect(compact).toContain("calls=30/~28c");
    expect(compact).toContain("*in-flight-est:run(~12/14c):edit_file");
    expect(compact).toContain("overrun-est:run(18/~14c):bash");

    // 6. Audience redaction: owner/model keep positive int estimates; publicLine keeps ONLY top-level aggregates
    const mod = redactProgressForAudience(forecastSummary, "model");
    expect(mod.estimatedCalls).toBe(28);
    expect(mod.tree[1]!.estimatedCalls).toBe(14);
    expect(mod.tree[1]!.estimateSource).toBe("plan");

    const pub = redactProgressForAudience(forecastSummary, "publicLine");
    expect(pub.estimatedCalls).toBe(28);
    expect(pub.estimateSource).toBe("history");
    expect(pub.tree).toEqual([]);
  });
});
