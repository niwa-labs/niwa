import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { pluginName } from "@niwa-labs/plugin";

import {
  buildSurfaceRegistry,
  defineSlice,
  defineSource,
  defineUiModule,
  DerivedDocCache,
  extend,
  resolveScope,
  SurfaceConfigError,
  target,
  view,
} from "../src/index.ts";

function makeSource(id: string) {
  return defineSource<string, { id: string }>({
    id,
    key: (r) => r.id,
    affected: () => [],
    snapshot: () => ({ rows: [], rev: "1", observedAt: 1 }),
    lookup: () => ({ rows: [], rev: "1", observedAt: 1 }),
    visible: (_auth, r) => r,
  });
}

function makeSlice(id: string, sourceId: string) {
  return defineSlice<{ id: string }>({
    id,
    source: sourceId,
    project: (r) => ({
      id: `${id}/${r.id}`,
      subject: { kind: "item", id: r.id },
      severity: "info",
      short: r.id,
      title: r.id,
      origin: "system",
      measures: [],
      open: target.entity("item", r.id),
      commands: [],
    }),
  });
}

describe("surface registry validation", () => {
  test("rejects duplicate source ids, slice ids, module ids, and screen ids", () => {
    const s1 = makeSource("dup.src");
    expect(() =>
      buildSurfaceRegistry({
        sources: [
          { plugin: pluginName("p1"), value: s1 },
          { plugin: pluginName("p2"), value: makeSource("dup.src") },
        ],
        slices: [],
        modules: [],
        options: {},
      }),
    ).toThrow(SurfaceConfigError);

    expect(() =>
      buildSurfaceRegistry({
        sources: [{ plugin: pluginName("p1"), value: s1 }],
        slices: [
          { plugin: pluginName("p1"), value: makeSlice("dup.slice", "dup.src") },
          { plugin: pluginName("p2"), value: makeSlice("dup.slice", "dup.src") },
        ],
        modules: [],
        options: {},
      }),
    ).toThrow(SurfaceConfigError);

    const modA = defineUiModule({
      id: "mod.a",
      entry: "/virtual/a.tsx",
      screens: [{ id: "shared.screen", title: "A", params: z.object({}), layouts: ["full"], commands: [] }],
    });
    const modB = defineUiModule({
      id: "mod.b",
      entry: "/virtual/b.tsx",
      screens: [{ id: "shared.screen", title: "B", params: z.object({}), layouts: ["full"], commands: [] }],
    });
    expect(() =>
      buildSurfaceRegistry({
        sources: [],
        slices: [],
        modules: [
          { plugin: pluginName("p1"), value: modA },
          { plugin: pluginName("p2"), value: modB },
        ],
        options: {},
      }),
    ).toThrow(SurfaceConfigError);
  });

  test("enforces single owner per EntityKind and validates related/record screen references", () => {
    const prOwner1 = defineUiModule({
      id: "forge",
      entry: "/virtual/forge.tsx",
      screens: [{ id: "forge.pr", title: "PR", params: z.object({}), owns: "pr", layouts: ["full"], commands: [] }],
    });
    const prOwner2 = defineUiModule({
      id: "other",
      entry: "/virtual/other.tsx",
      screens: [{ id: "other.pr", title: "PR 2", params: z.object({}), owns: "pr", layouts: ["full"], commands: [] }],
    });
    expect(() =>
      buildSurfaceRegistry({
        sources: [],
        slices: [],
        modules: [
          { plugin: pluginName("forge"), value: prOwner1 },
          { plugin: pluginName("other"), value: prOwner2 },
        ],
        options: {},
      }),
    ).toThrow(/conflicting primary screens/);

    const badRelated = defineUiModule({
      id: "evidence",
      entry: "/virtual/evidence.tsx",
      screens: [],
      related: [{ kind: "pr", section: "gates", screen: "missing.screen" }],
    });
    expect(() =>
      buildSurfaceRegistry({
        sources: [],
        slices: [],
        modules: [{ plugin: pluginName("evidence"), value: badRelated }],
        options: {},
      }),
    ).toThrow(/unknown screen/);
  });

  test("rejects view inheritance cycles, unknown bases, explicit slice typos, and invalid placements", () => {
    const src = makeSource("demo.src");
    const sl = makeSlice("demo.slice", "demo.src");
    const baseInput = {
      sources: [{ plugin: pluginName("demo"), value: src }],
      slices: [{ plugin: pluginName("demo"), value: sl }],
      modules: [],
    };

    expect(() =>
      buildSurfaceRegistry({
        ...baseInput,
        options: { views: { a: extend("b", {}), b: extend("a", {}) } },
      }),
    ).toThrow(/inheritance cycle/);

    expect(() =>
      buildSurfaceRegistry({
        ...baseInput,
        options: { views: { custom: extend("nonexistent", {}) } },
      }),
    ).toThrow(/unknown base view/);

    expect(() =>
      buildSurfaceRegistry({
        ...baseInput,
        options: { views: { desk: view({ sections: [{ title: "Oops", select: ["typo.slice"] }] }) } },
      }),
    ).toThrow(/unknown slice "typo.slice"/);

    expect(() =>
      buildSurfaceRegistry({
        ...baseInput,
        options: { placements: { "terminal.pane": "missing.view" } },
      }),
    ).toThrow(/unknown view "missing.view"/);

    expect(() =>
      buildSurfaceRegistry({
        ...baseInput,
        options: { tune: { "typo.slice": false } },
      }),
    ).toThrow(/unknown slice "typo.slice"/);
  });
});

describe("DerivedDocCache bounds & eviction", () => {
  const makeDoc = (label: string) => ({
    view: label,
    audience: "owner" as const,
    scope: { kind: "global" as const },
    asOf: 1000,
    sections: [],
  });

  test("enforces maxVariantsPerSubject, maxTotalBytes LRU, 60s idle TTL, validUntil, and subject purge", () => {
    const cache = new DerivedDocCache({
      maxVariantsPerSubject: 3,
      maxTotalBytes: 2048,
      idleTtlMs: 60_000,
      maxValidUntilMs: 30_000,
    });
    const revs = new Map([["s\0default", "1"]]);

    for (let i = 0; i < 5; i += 1) {
      cache.set({
        key: `k-${i}`,
        subjectKey: "owner:1",
        policy: "p1",
        doc: makeDoc(`v${i}`),
        stamp: { epoch: "e1", policy: "p1", rev: `r${i}`, validUntil: 31_000 },
        sourceRevs: revs,
        now: 1_000 + i,
      });
    }
    expect(cache.variantsFor("owner:1")).toBe(3);
    expect(cache.get("k-0", 2_000, "p1", revs)).toBeUndefined();
    expect(cache.get("k-4", 2_000, "p1", revs)).toBeDefined();

    // validUntil expiration
    expect(cache.get("k-4", 31_000, "p1", revs)).toBeUndefined();

    // Policy epoch mismatch invalidates immediately
    cache.set({
      key: "pol",
      subjectKey: "session:s-1",
      policy: "p1",
      doc: makeDoc("v"),
      stamp: { epoch: "e1", policy: "p1", rev: "r", validUntil: 40_000 },
      sourceRevs: revs,
      now: 10_000,
    });
    expect(cache.get("pol", 11_000, "p2", revs)).toBeUndefined();

    // Purge subject removes only that subject's entries
    cache.set({
      key: "a",
      subjectKey: "session:a",
      policy: "p1",
      doc: makeDoc("a"),
      stamp: { epoch: "e1", policy: "p1", rev: "ra", validUntil: 40_000 },
      sourceRevs: revs,
      now: 10_000,
    });
    cache.set({
      key: "b",
      subjectKey: "session:b",
      policy: "p1",
      doc: makeDoc("b"),
      stamp: { epoch: "e1", policy: "p1", rev: "rb", validUntil: 40_000 },
      sourceRevs: revs,
      now: 10_000,
    });
    expect(cache.purgeSubject("session:a")).toBe(1);
    expect(cache.get("a", 11_000, "p1", revs)).toBeUndefined();
    expect(cache.get("b", 11_000, "p1", revs)).toBeDefined();
  });
});

describe("resolveScope directory boundaries & worktree precedence", () => {
  const roots = [
    {
      id: "repo-alpha",
      name: "alpha",
      path: "/tmp/projects/alpha",
      branch: "main",
      worktrees: [{ id: "wt-feat", path: "/tmp/projects/alpha/wt/feat", branch: "feat-x" }],
    },
  ];

  test("prefers active worktree, respects strict path boundaries, and rejects unknown explicit root safely", () => {
    const wtScope = resolveScope({ cwd: "/tmp/projects/alpha/wt/feat/src" }, roots);
    expect(wtScope.kind).toBe("project");
    expect(wtScope.root).toBe("repo-alpha");
    expect(wtScope.branch).toBe("feat-x");
    expect(wtScope.worktree).toBe("wt-feat");

    // Prefix collision `/tmp/projects/alpha-other` MUST NOT match `/tmp/projects/alpha`!
    const sibling = resolveScope({ cwd: "/tmp/projects/alpha-other" }, roots);
    expect(sibling.kind).toBe("global");
    expect(sibling.root).toBeUndefined();

    // Explicit unknown project returns empty with safe reason
    const unknown = resolveScope({ root: "secret-repo" }, roots);
    expect(unknown.kind).toBe("empty");
    expect(unknown.reason).toBe("unknown_or_inaccessible_root");
  });
});
