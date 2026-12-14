import { expect, test } from "bun:test";
import { z } from "zod";

import {
  CAUSES_ACTION,
  connect,
  DESCRIBE_ACTION,
  RECORDS_READ_ACTION,
  RECORDS_SEARCH_ACTION,
  STATUS_ACTION,
  storedRecordSchema,
  TRACE_ACTION,
} from "@niwa-labs/client";
import { action, actionName, Address, grant, principalOf, record } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin, PLUGIN_RELEASES } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";

const Note = record("compact.note", z.object({ n: z.number(), body: z.string() }), { open: true });
const StepIntent = record("niwa.step.intent", z.object({ step: z.string() }), { open: true });
const SessionActivity = record("session.activity", z.object({ text: z.string() }), { open: true });

test("wire describe filters Description.plugins by grant and stamps plugin ownership + internal flag", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin(
      "alpha",
      (api) => {
        api.action(
          action("alpha.list", {
            description: "List alpha items.",
            input: z.object({ from: Address.optional(), to: Address.optional() }),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "read",
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary: "Manage alpha test items", skill: "niwa-alpha" },
    ),
  );
  host.use(
    plugin(
      "beta-internal",
      (api) => {
        api.action(
          action("beta.hidden", {
            description: "Hidden helper.",
            input: z.object({}),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "read",
            internal: true,
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary: "Should stay hidden when only internal actions exist" },
    ),
  );
  host.use(
    plugin("gamma-nosummary", (api) => {
      api.action(
        action("gamma.ping", {
          description: "Ping gamma.",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
          recovery: "repeat",
          effect: "read",
          run: () => ({ ok: true }),
        }),
      );
    }),
  );

  await host.serve();
  const owner = await connectAsOwner(home.path);
  const scopedToken = host.issueToken(principalOf("session", "scoped"), {
    grant: grant(["alpha.list", "niwa.describe"]),
  });
  const scoped = await connect({ home: home.path, id: "scoped", token: scopedToken });

  try {
    const ownerDesc = await owner.describe();
    expect(ownerDesc.actions.find((a) => a.name === "niwa.host.stop")?.internal).toBe(true);
    expect(ownerDesc.actions.find((a) => a.name === "alpha.list")?.plugin).toBe("alpha");
    expect(ownerDesc.actions.find((a) => a.name === "niwa.describe")?.plugin).toBe("host");
    expect(ownerDesc.actions.find((a) => a.name === "access.mine")?.plugin).toBe("access");
    expect(ownerDesc.actions.find((a) => a.name === "plugin.releases")?.plugin).toBe("plugin");

    // beta-internal has only internal actions; gamma-nosummary has no summary.
    expect(ownerDesc.plugins?.map((p) => p.name)).toEqual(["host", "access", "plugin", "alpha"]);
    expect(ownerDesc.plugins?.find((p) => p.name === "alpha")?.skill).toBe("niwa-alpha");
    expect(ownerDesc.plugins?.find((p) => p.name === "host")?.skill).toBeUndefined();
    const describedAction = (await owner.call(DESCRIBE_ACTION, {})) as {
      plugins?: Array<{ name: string; summary?: string; skill?: string }>;
    };
    expect(describedAction.plugins?.find((p) => p.name === "alpha")?.skill).toBe("niwa-alpha");
    expect(ownerDesc.plugins?.find((p) => p.name === "access")?.summary).toBe(
      "Grants, access profiles, rule checks, and switch",
    );
    expect(ownerDesc.plugins?.find((p) => p.name === "plugin")?.summary).toBe(
      "Dynamic plugin installs, rollbacks, and release history",
    );

    // Scoped caller sees only plugins with permitted public actions.
    const scopedDesc = await scoped.describe();
    expect(scopedDesc.plugins?.map((p) => p.name)).toEqual(["host", "alpha"]);
    expect(scopedDesc.actions.length).toBe(ownerDesc.actions.length);

    // Narrow caller with only access.mine sees only the access domain.
    const accessOnlyToken = host.issueToken(principalOf("session", "access-only"), {
      grant: grant(["access.mine"]),
    });
    const accessOnly = await connect({ home: home.path, id: "access-only", token: accessOnlyToken });
    try {
      const accessDesc = await accessOnly.describe();
      expect(accessDesc.plugins).toEqual([
        { name: "access", summary: "Grants, access profiles, rule checks, and switch" },
      ]);
    } finally {
      await accessOnly.close();
    }

    // Narrow caller with no host actions sees only alpha.
    const alphaOnlyToken = host.issueToken(principalOf("session", "alpha-only"), {
      grant: grant(["alpha.list"]),
    });
    const alphaOnly = await connect({ home: home.path, id: "alpha-only", token: alphaOnlyToken });
    try {
      const alphaDesc = await alphaOnly.describe();
      expect(alphaDesc.plugins?.map((p) => p.name)).toEqual(["alpha"]);
    } finally {
      await alphaOnly.close();
    }
  } finally {
    await scoped.close();
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.describe is compact by default, compacts schemas on demand, hides internal & generated families, and paginates", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin(
      "demo",
      (api) => {
        api.declare(Note);
        api.action(
          action("demo.send", {
            description: "Send demo message.",
            input: z.strictObject({ from: Address, to: Address }),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "write",
            run: () => ({ ok: true }),
          }),
        );
        api.action(
          action("flow.my-flow", {
            description: "Generated flow.",
            input: z.object({}),
            output: z.object({}),
            recovery: "repeat",
            effect: "read",
            run: () => ({}),
          }),
        );
        api.action(
          action("session.start.codex", {
            description: "Generated session starter.",
            input: z.object({}),
            output: z.object({}),
            recovery: "repeat",
            effect: "write",
            run: () => ({}),
          }),
        );
      },
      { summary: "Demo messaging actions" },
    ),
  );

  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const bare = (await owner.call(DESCRIBE_ACTION, {})) as {
      actions: Array<{ name: string; input?: unknown; output?: unknown }>;
      generatedFamilies?: Array<{ prefix: string; count: number }>;
      plugins?: Array<{ name: string; summary?: string }>;
      nextCursor?: string;
      hasMore?: true;
      total: number;
    };
    expect(Buffer.byteLength(JSON.stringify(bare), "utf8")).toBeLessThan(6 * 1024);
    expect(bare.actions.every((a) => a.input === undefined && a.output === undefined)).toBe(true);
    expect(bare.actions.some((a) => a.name === "niwa.host.stop")).toBe(false);
    expect(bare.actions.some((a) => a.name === "flow.my-flow")).toBe(false);
    expect(bare.generatedFamilies).toEqual([
      { prefix: "flow.", count: 1 },
      { prefix: "session.start.", count: 1 },
    ]);
    expect(bare.plugins?.some((p) => p.name === "demo")).toBe(true);

    // Explicit 1..5 names default to schemas="both" compacted via compactJsonSchema.
    const single = (await owner.call(DESCRIBE_ACTION, { names: ["demo.send"] })) as {
      actions: Array<{ name: string; input: Record<string, unknown>; output: Record<string, unknown> }>;
    };
    expect(single.actions).toHaveLength(1);
    expect(single.actions[0]?.input["$schema"]).toBeUndefined();
    expect((single.actions[0]?.input["$defs"] as Record<string, unknown>)?.["Address"]).toBeDefined();

    // Pagination collects all actions without gaps or duplicates.
    const seen: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = (await owner.call(DESCRIBE_ACTION, { limit: 5, ...(cursor ? { cursor } : {}) })) as {
        actions: Array<{ name: string }>;
        nextCursor?: string;
        total: number;
      };
      seen.push(...page.actions.map((a) => a.name));
      cursor = page.nextCursor;
      if (cursor === undefined) {
        expect(seen.length).toBe(page.total);
        break;
      }
    }
    expect(new Set(seen).size).toBe(seen.length);

    // section: "types" lists record types with optional compacted schema.
    const types = (await owner.call(DESCRIBE_ACTION, { section: "types", prefix: "compact.", schemas: "input" })) as {
      types: Array<{ name: string; schema?: Record<string, unknown> }>;
    };
    expect(types.types).toHaveLength(1);
    expect(types.types[0]?.name).toBe("compact.note");
    expect(types.types[0]?.schema?.["$schema"]).toBeUndefined();
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.records.read supports compact summaries, backward cursor pagination, point id + chunked UTF-8 field reading, and detail='record'", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(plugin("notes", (api) => api.declare(Note)));
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const emitted: string[] = [];
    for (let i = 1; i <= 25; i += 1) {
      const rec = await owner.emit(Note, { n: i, body: `entry-${String(i)}-${"a".repeat(300)}` });
      emitted.push(rec.id);
    }

    // Bare read returns latest 20 summaries with preview + truncated + totalBytes + readHint and backward nextCursor.
    const first = (await owner.call(RECORDS_READ_ACTION, { types: ["compact.note"] })) as {
      records: Array<{ id: string; preview?: string; truncated?: true; totalBytes?: number; readHint?: string; data?: unknown }>;
      next: number;
      nextCursor?: string;
      hasMore?: true;
    };
    expect(first.records).toHaveLength(20);
    expect(first.records[0]?.data).toBeUndefined();
    expect(first.records[0]?.preview).toBeDefined();
    expect(first.records[0]?.truncated).toBe(true);
    expect(first.records[0]?.totalBytes).toBeGreaterThan(300);
    expect(first.records[0]?.readHint).toContain(`niwa.records.read({ id: "${first.records[0]!.id}", detail: "record" })`);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeDefined();

    // Second backward page yields the remaining 5 older records with no gaps/duplicates.
    const second = (await owner.call(RECORDS_READ_ACTION, {
      types: ["compact.note"],
      cursor: first.nextCursor,
    })) as { records: Array<{ id: string }>; nextCursor?: string; hasMore?: true };
    expect(second.records).toHaveLength(5);
    expect(second.nextCursor).toBeUndefined();
    expect(second.hasMore).toBeUndefined();
    expect([...second.records.map((r) => r.id), ...first.records.map((r) => r.id)]).toEqual(emitted);

    // detail: "record" passes strict storedRecordSchema.parse.
    const full = (await owner.call(RECORDS_READ_ACTION, {
      id: emitted[0],
      detail: "record",
    })) as { records: unknown[] };
    expect(full.records).toHaveLength(1);
    const parsedFull = storedRecordSchema.parse(full.records[0]);
    expect(parsedFull.id).toBe(emitted[0]);

    // Chunked field reading reassembles a large UTF-8 string field losslessly.
    const bigText = "Привет 🌍 JSON \"escape\"\n".repeat(400);
    const bigRec = await owner.emit(Note, { n: 99, body: bigText });
    let offset: number | undefined = 0;
    let assembled = "";
    while (offset !== undefined) {
      const res = (await owner.call(RECORDS_READ_ACTION, {
        id: bigRec.id,
        field: "body",
        offsetBytes: offset,
        maxBytes: 2048,
      })) as { chunk: { text: string; nextOffsetBytes?: number; totalBytes: number } };
      assembled += res.chunk.text;
      offset = res.chunk.nextOffsetBytes;
    }
    expect(assembled).toBe(bigText);

    // Conflicting options are rejected.
    await expect(owner.call(RECORDS_READ_ACTION, { limit: 5, tail: 5 })).rejects.toThrow("both tail and limit");
    await expect(owner.call(RECORDS_READ_ACTION, { from: 0, cursor: first.nextCursor })).rejects.toThrow(
      "both cursor and from",
    );
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.records.search excludes default noise unless explicitly requested or includeNoise=true", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(plugin("noise-test", (api) => api.declare(Note, StepIntent, SessionActivity)));
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    await owner.emit(Note, { n: 1, body: "signal" });
    await owner.emit(StepIntent, { step: "s1" });
    await owner.emit(SessionActivity, { text: "tick" });

    const defaultRes = (await owner.call(RECORDS_SEARCH_ACTION, {})) as {
      records: Array<{ type: string }>;
    };
    expect(defaultRes.records.some((r) => r.type === "compact.note")).toBe(true);
    expect(defaultRes.records.some((r) => r.type === "niwa.step.intent")).toBe(false);
    expect(defaultRes.records.some((r) => r.type === "session.activity")).toBe(false);

    const explicitNoise = (await owner.call(RECORDS_SEARCH_ACTION, {
      types: ["session.activity"],
    })) as { records: Array<{ type: string }> };
    expect(explicitNoise.records.map((r) => r.type)).toEqual(["session.activity"]);

    const withNoise = (await owner.call(RECORDS_SEARCH_ACTION, { includeNoise: true })) as {
      records: Array<{ type: string }>;
    };
    expect(withNoise.records.some((r) => r.type === "niwa.step.intent")).toBe(true);
    expect(withNoise.records.some((r) => r.type === "session.activity")).toBe(true);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.trace and niwa.causes return paged graphs with maxDepth/depthCapped while wire trace/causes remain arrays", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const StepA = record("walk.a", z.object({ step: z.number() }), { open: true });
  const StepB = record("walk.b", z.object({ step: z.number() }), { open: true });
  host.use(plugin("walk", (api) => api.declare(StepA, StepB)));
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    // Build a linked chain of depth 4: r0 <- r1 <- r2 <- r3 <- r4.
    const r0 = await owner.emit(StepA, { step: 0 });
    const r1 = await owner.emit(StepB, { step: 1 }, { links: [r0.id] });
    const r2 = await owner.emit(StepA, { step: 2 }, { links: [r1.id] });
    const r3 = await owner.emit(StepB, { step: 3 }, { links: [r2.id] });
    const r4 = await owner.emit(StepA, { step: 4 }, { links: [r3.id] });

    // Action niwa.trace caps depth at maxDepth=2 and signals depthCapped=true.
    const capped = (await owner.call(TRACE_ACTION, { id: r0.id, maxDepth: 2 })) as {
      nodes: Array<{ id: string; depth: number; cause: string | null; root: string }>;
      depthCapped?: true;
    };
    expect(capped.depthCapped).toBe(true);
    expect(capped.nodes.map((n) => [n.id, n.depth])).toEqual([
      [r0.id, 0],
      [r1.id, 1],
      [r2.id, 2],
    ]);
    // Graph edges (`cause`, `root`) stay visible on trace nodes.
    expect(capped.nodes[0]?.root).toBe(r0.id);
    expect("cause" in capped.nodes[0]!).toBe(true);

    // Type filter preserves transitive reachability (r0 -> r2 -> r4 skipping walk.b).
    const filtered = (await owner.call(TRACE_ACTION, {
      id: r0.id,
      types: ["walk.a"],
      limit: 2,
    })) as { nodes: Array<{ id: string }>; nextCursor?: string; hasMore?: true };
    expect(filtered.nodes.map((n) => n.id)).toEqual([r0.id, r2.id]);
    expect(filtered.hasMore).toBe(true);
    const filteredNext = (await owner.call(TRACE_ACTION, {
      id: r0.id,
      types: ["walk.a"],
      limit: 2,
      cursor: filtered.nextCursor,
    })) as { nodes: Array<{ id: string }>; nextCursor?: string };
    expect(filteredNext.nodes.map((n) => n.id)).toEqual([r4.id]);
    expect(filteredNext.nextCursor).toBeUndefined();

    // Action niwa.causes walks upward with pagination & maxDepth.
    const up = (await owner.call(CAUSES_ACTION, { id: r4.id, limit: 2 })) as {
      nodes: Array<{ id: string }>;
      nextCursor?: string;
      hasMore?: true;
    };
    expect(up.nodes.map((n) => n.id)).toEqual([r3.id, r2.id]);
    expect(up.hasMore).toBe(true);
    const up2 = (await owner.call(CAUSES_ACTION, { id: r4.id, limit: 2, cursor: up.nextCursor })) as {
      nodes: Array<{ id: string }>;
      nextCursor?: string;
    };
    expect(up2.nodes.map((n) => n.id)).toEqual([r1.id, r0.id]);
    expect(up2.nextCursor).toBeUndefined();

    // Wire operations op:"trace" and op:"causes" still return canonical arrays!
    const wireTrace = await owner.trace(r0.id);
    expect(Array.isArray(wireTrace)).toBe(true);
    expect(wireTrace).toHaveLength(5);
    const wireCauses = await owner.causes(r4.id);
    expect(Array.isArray(wireCauses)).toBe(true);
    expect(wireCauses).toHaveLength(4);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.host.status and access.* actions return compact paginated responses", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin("p-empty", (api) => {
      api.summarize(() => ({}));
    }),
  );
  host.use(
    plugin(
      "p-full",
      (api) => {
        api.summarize(() => ({ active: 3 }));
      },
      { version: "2.0.0" },
    ),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);

  try {
    // Base status is minimal & fast: returns pid/version/uptimeMs/health/seq/pluginCount without walking plugins or running summarize().
    const baseStatus = (await owner.call(STATUS_ACTION, {})) as {
      pid: number;
      version?: string;
      uptimeMs?: number;
      health?: string;
      pluginCount: number;
      plugins: Array<{ name: string; version?: string; summary?: Record<string, number> }>;
    };
    expect(baseStatus.pid).toBe(process.pid);
    expect(typeof baseStatus.version).toBe("string");
    expect(baseStatus.health).toBe("ok");
    expect(baseStatus.pluginCount).toBe(2);
    expect(baseStatus.plugins).toEqual([]);

    // detail:"full" returns paginated plugin entries with version and diagnostic summarize() counters.
    const statusFullAll = (await owner.call(STATUS_ACTION, { detail: "full" })) as {
      pluginCount: number;
      plugins: Array<{
        name: string;
        version?: string;
        summary?: Record<string, number>;
        summaryAgeMs?: number;
      }>;
    };
    expect(statusFullAll.pluginCount).toBe(2);
    expect(statusFullAll.plugins.find((p) => p.name === "p-empty")).toEqual({
      name: "p-empty",
      version: "1",
      summary: {},
      summaryAgeMs: expect.any(Number),
    });
    expect(statusFullAll.plugins.find((p) => p.name === "p-full")).toEqual({
      name: "p-full",
      version: "2.0.0",
      summary: { active: 3 },
      summaryAgeMs: expect.any(Number),
    });

    // Filtering by plugin also returns full diagnostic detail.
    const statusFull = (await owner.call(STATUS_ACTION, { plugin: "p-empty" })) as {
      plugins: Array<{
        name: string;
        version?: string;
        summary?: Record<string, number>;
        summaryAgeMs?: number;
      }>;
    };
    expect(statusFull.plugins).toEqual([
      { name: "p-empty", version: "1", summary: {}, summaryAgeMs: expect.any(Number) },
    ]);

    // access.profile.set returns compact receipt without echoing rules unless requested.
    const rules = Array.from({ length: 15 }, (_, i) => `call:demo.a${String(i)}`);
    const setReceipt = (await owner.call(actionName("access.profile.set"), {
      name: "team",
      rules,
    })) as { name: string; ruleCount: number; seq: number; rules?: unknown };
    expect(setReceipt.name).toBe("team");
    expect(setReceipt.ruleCount).toBe(15);
    expect(setReceipt.seq).toBeGreaterThan(0);
    expect(setReceipt.rules).toBeUndefined();

    // access.profile.get paginates rules and omits sibling `names`.
    const prof1 = (await owner.call(actionName("access.profile.get"), {
      name: "team",
      limit: 10,
    })) as { name: string; ruleCount: number; rules: string[]; names?: unknown; nextCursor?: string };
    expect(prof1.names).toBeUndefined();
    expect(prof1.ruleCount).toBe(15);
    expect(prof1.rules).toHaveLength(10);
    const prof2 = (await owner.call(actionName("access.profile.get"), {
      name: "team",
      limit: 10,
      cursor: prof1.nextCursor,
    })) as { rules: string[]; nextCursor?: string };
    expect([...prof1.rules, ...prof2.rules]).toEqual(rules);
    expect(prof2.nextCursor).toBeUndefined();

    // access.profile.get without name lists names with default indicator.
    const listed = (await owner.call(actionName("access.profile.get"), {})) as {
      default?: string;
      names: string[];
    };
    expect(listed.default).toBe("default");
    expect(listed.names).toContain("team");

    // access.mine paginates rules on a large grant.
    const bigRules = Array.from({ length: 25 }, (_, i) => `call:demo.r${String(i)}`);
    const tok = host.issueToken(principalOf("session", "big"), {
      grant: grant(["access.mine", ...bigRules]),
    });
    const bigClient = await connect({ home: home.path, id: "big", token: tok });
    try {
      const m1 = (await bigClient.call(actionName("access.mine"), { limit: 15 })) as {
        ruleCount: number;
        rules: string[];
        nextCursor?: string;
      };
      expect(m1.ruleCount).toBe(26);
      expect(m1.rules).toHaveLength(15);
      const m2 = (await bigClient.call(actionName("access.mine"), {
        limit: 15,
        cursor: m1.nextCursor,
      })) as { rules: string[]; nextCursor?: string };
      expect(m1.rules.length + m2.rules.length).toBe(26);
      expect(m2.nextCursor).toBeUndefined();

      const mSummary = (await bigClient.call(actionName("access.mine"), { includeRules: false })) as {
        ruleCount: number;
        rules?: unknown;
      };
      expect(mSummary.ruleCount).toBe(26);
      expect(mSummary.rules).toBeUndefined();
    } finally {
      await bigClient.close();
    }

    // plugin.releases summary mode works cleanly when empty.
    const rels = (await owner.call(PLUGIN_RELEASES, {})) as { releases: unknown[] };
    expect(rels.releases).toEqual([]);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("access.explain omits record echo & empty chain and paginates grant rules via sectionGrant; access.grant.close paginates closed cascade", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin("explain-test", (api) => {
      api.action(
        action("explain.ping", {
          description: "Ping.",
          input: z.object({}),
          output: z.object({ ok: z.boolean() }),
          recovery: "repeat",
          effect: "read",
          run: () => ({ ok: true }),
        }),
      );
    }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const rules = Array.from({ length: 14 }, (_, i) => `call:demo.r${String(i)}`);
  const parentToken = host.issueToken(principalOf("session", "parent"), {
    grant: grant(["access.mine", ...rules]),
  });
  const parentClient = await connect({ home: home.path, id: "parent", token: parentToken });

  try {
    await expect(parentClient.call(actionName("explain.ping"), {})).rejects.toThrow("not in the grant");
    const decisions = await host.records.read({ types: ["niwa.access.decided"] });
    const denied = decisions.find((r) => (r.data as { name?: string }).name === "explain.ping");
    expect(denied).toBeDefined();

    // First screen omits record echo, omits empty chain, summarizes grant without full rules.
    const explained = (await owner.call(actionName("access.explain"), { record: denied!.id })) as {
      record?: unknown;
      outcome: string;
      verb?: string;
      name?: string;
      grant?: { id: string; ruleCount: number; rules?: unknown };
      chain?: unknown;
    };
    expect(explained.record).toBeUndefined();
    expect(explained.chain).toBeUndefined();
    expect(explained.outcome).toBe("denied");
    expect(explained.verb).toBe("call");
    expect(explained.name).toBe("explain.ping");
    expect(explained.grant?.ruleCount).toBe(15);
    expect(explained.grant?.rules).toBeUndefined();

    // sectionGrant pages that grant's rules in original order.
    const sec1 = (await owner.call(actionName("access.explain"), {
      record: denied!.id,
      sectionGrant: explained.grant!.id,
      limit: 10,
    })) as { grant?: { rules?: string[] }; nextCursor?: string; hasMore?: true };
    expect(sec1.grant?.rules).toHaveLength(10);
    expect(sec1.hasMore).toBe(true);
    const sec2 = (await owner.call(actionName("access.explain"), {
      record: denied!.id,
      sectionGrant: explained.grant!.id,
      limit: 10,
      cursor: sec1.nextCursor,
    })) as { grant?: { rules?: string[] }; nextCursor?: string };
    expect(sec2.grant?.rules).toHaveLength(5);
    expect(sec2.nextCursor).toBeUndefined();

    // Close a parent with 12 living child grants -> paginates closed list without re-executing close!
    const parentPrincipal = principalOf("session", "cascade-parent");
    const pTok = host.issueToken(parentPrincipal, { grant: grant(["access.mine"]) });
    const pClient = await connect({ home: home.path, id: "cascade-parent", token: pTok });
    const parentGrantId = ((await pClient.call(actionName("access.mine"), {})) as { grant: string }).grant;
    await pClient.close();
    for (let i = 0; i < 12; i += 1) {
      host.issueToken(principalOf("session", `child-${String(i)}`), {
        grant: grant(["access.mine"]),
        parent: { kind: "client", id: "cascade-parent" as any, principal: parentPrincipal, grant: parentGrantId as any },
      });
    }

    const close1 = (await owner.call(actionName("access.grant.close"), {
      principal: parentPrincipal,
      reason: "test cascade",
      limit: 5,
    })) as { closedCount: number; closed: Array<{ kind: string; id: string }>; nextCursor?: string; hasMore?: true };
    expect(close1.closedCount).toBe(13);
    expect(close1.closed).toHaveLength(5);
    expect(close1.hasMore).toBe(true);

    const collected = [...close1.closed];
    let cursor = close1.nextCursor;
    while (cursor !== undefined) {
      const next = (await owner.call(actionName("access.grant.close"), {
        principal: parentPrincipal,
        limit: 5,
        cursor,
      })) as { closedCount: number; closed: Array<{ kind: string; id: string }>; nextCursor?: string };
      collected.push(...next.closed);
      cursor = next.nextCursor;
    }
    expect(collected).toHaveLength(13);
    expect(collected.at(-1)?.id).toBe("cascade-parent");
  } finally {
    await parentClient.close();
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("plugin.releases returns compact summaries by default, full details via id/detail='full', and paginates", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const stmt = host.db.sqlite.prepare(
      "INSERT INTO plugin_releases (id, plugin, version, module, snapshot_path, hash, status, previous_id, error, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (let i = 1; i <= 14; i += 1) {
      const err = i % 3 === 0 ? `Failure detail ${"x".repeat(300)}` : null;
      stmt.run(
        `rel_${String(i).padStart(3, "0")}`,
        i <= 12 ? "alpha/mod" : "beta/mod",
        `1.0.${String(i)}`,
        `/tmp/mod-${String(i)}.ts`,
        `/tmp/.snap-${String(i)}.ts`,
        "a".repeat(64),
        err ? "failed" : "active",
        null,
        err,
        1000 + i,
        1000 + i,
      );
    }

    // Default summary returns 10 newest items without snapshotPath/module/hash.
    const page1 = (await owner.call(PLUGIN_RELEASES, { plugin: "alpha/mod" })) as {
      releases: Array<Record<string, unknown>>;
      nextCursor?: string;
      hasMore?: true;
    };
    expect(page1.releases).toHaveLength(10);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    expect(page1.releases[0]?.["id"]).toBe("rel_012");
    expect(page1.releases[0]?.["snapshotPath"]).toBeUndefined();
    expect(page1.releases[0]?.["module"]).toBeUndefined();
    expect(page1.releases[0]?.["hash"]).toBeUndefined();
    expect(page1.releases[0]?.["hasError"]).toBe(true);
    expect(typeof page1.releases[0]?.["errorPreview"]).toBe("string");
    expect(page1.releases[0]?.["errorTruncated"]).toBe(true);
    expect(page1.releases[0]?.["errorTotalBytes"]).toBe(Buffer.byteLength(`Failure detail ${"x".repeat(300)}`, "utf8"));
    expect(page1.releases[0]?.["readHint"]).toBe('plugin.releases({ id: "rel_012" })');

    // Second page collects remaining 2 items.
    const page2 = (await owner.call(PLUGIN_RELEASES, {
      plugin: "alpha/mod",
      cursor: page1.nextCursor,
    })) as { releases: Array<{ id: string }>; nextCursor?: string };
    expect(page2.releases.map((r) => r.id)).toEqual(["rel_002", "rel_001"]);
    expect(page2.nextCursor).toBeUndefined();

    // Point read by id returns full details including hash, module, snapshotPath, error.
    const byId = (await owner.call(PLUGIN_RELEASES, { id: "rel_012" })) as {
      releases: Array<{ id: string; hash?: string; snapshotPath?: string; module?: string; error?: string }>;
    };
    expect(byId.releases).toHaveLength(1);
    expect(byId.releases[0]?.hash).toBe("a".repeat(64));
    expect(byId.releases[0]?.snapshotPath).toBe("/tmp/.snap-12.ts");
    expect(byId.releases[0]?.error?.length).toBeGreaterThan(300);

    // Status filter works cleanly.
    const failedOnly = (await owner.call(PLUGIN_RELEASES, { plugin: "alpha/mod", status: "failed" })) as {
      releases: Array<{ id: string; status: string }>;
    };
    expect(failedOnly.releases.every((r) => r.status === "failed")).toBe(true);
    expect(failedOnly.releases.map((r) => r.id)).toEqual(["rel_012", "rel_009", "rel_006", "rel_003"]);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("socket-connected owner sees irreversible actions and their plugins in niwa.describe", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin(
      "danger",
      (api) => {
        api.action(
          action("danger.merge", {
            description: "Merge a pull request.",
            effect: "irreversible",
            recovery: "do-not-repeat",
            input: z.object({}),
            output: z.object({ ok: z.boolean() }),
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary: "Irreversible merge operations" },
    ),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const overview = (await owner.call(DESCRIBE_ACTION, {})) as {
      plugins?: Array<{ name: string; summary?: string }>;
    };
    expect(overview.plugins?.some((p) => p.name === "danger")).toBe(true);

    const actionsRes = (await owner.call(DESCRIBE_ACTION, {
      section: "actions",
      prefix: "danger.",
    })) as { actions: Array<{ name: string; effect: string }> };
    expect(actionsRes.actions).toEqual([
      expect.objectContaining({ name: "danger.merge", effect: "irreversible" }),
    ]);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("niwa.records.read and niwa.records.search clamp oversized record.data with totalBytes and readHint, and following readHint returns full data", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  host.use(
    plugin("notes", (api) => {
      api.declare(Note);
    }),
  );
  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const payload = { n: 1, body: "X".repeat(25_000) };
    const emitted = await owner.emit(Note, payload);
    const expectedBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");

    type RecordRow = { id: string; data?: unknown; preview?: string; truncated?: boolean; totalBytes?: number; readHint?: string };

    const assertTruncatedMeta = (row: RecordRow | undefined) => {
      expect(row?.data).toBeUndefined();
      expect(row?.truncated).toBe(true);
      expect(row?.totalBytes).toBe(expectedBytes);
      expect(row?.readHint).toContain(`niwa.records.read({ id: "${emitted.id}", detail: "record" })`);
      expect(row?.readHint).toContain(`niwa.records.read({ id: "${emitted.id}", field: "data", offsetBytes: 0 })`);
    };

    const tailRead = (await owner.call(RECORDS_READ_ACTION, {
      types: [Note.name],
      includeData: true,
    })) as { records: RecordRow[] };
    expect(Buffer.byteLength(JSON.stringify(tailRead), "utf8")).toBeLessThanOrEqual(16_384);
    expect(tailRead.records).toHaveLength(1);
    assertTruncatedMeta(tailRead.records[0]);
    expect(tailRead.records[0]?.preview).toContain("XXXX");

    const forwardRead = (await owner.call(RECORDS_READ_ACTION, {
      from: 0,
      types: [Note.name],
      includeData: true,
    })) as { records: RecordRow[] };
    expect(Buffer.byteLength(JSON.stringify(forwardRead), "utf8")).toBeLessThanOrEqual(16_384);
    assertTruncatedMeta(forwardRead.records[0]);

    const searchRead = (await owner.call(RECORDS_SEARCH_ACTION, {
      types: [Note.name],
      includeData: true,
    })) as { records: RecordRow[] };
    expect(Buffer.byteLength(JSON.stringify(searchRead), "utf8")).toBeLessThanOrEqual(16_384);
    assertTruncatedMeta(searchRead.records[0]);

    const summaryRead = (await owner.call(RECORDS_READ_ACTION, {
      types: [Note.name],
    })) as { records: RecordRow[] };
    assertTruncatedMeta(summaryRead.records[0]);

    // Following readHint with detail: "record" returns the full unclipped record.
    const fullRecord = (await owner.call(RECORDS_READ_ACTION, {
      id: emitted.id,
      detail: "record",
    })) as { records: Array<{ id: string; data: { n: number; body: string } }> };
    expect(fullRecord.records).toHaveLength(1);
    expect(fullRecord.records[0]?.data).toEqual(payload);

    // Following readHint with chunked field: "data" reassembles the exact full JSON payload.
    let offset: number | undefined = 0;
    let assembled = "";
    while (offset !== undefined) {
      const page = (await owner.call(RECORDS_READ_ACTION, {
        id: emitted.id,
        field: "data",
        offsetBytes: offset,
      })) as { chunk: { text: string; nextOffsetBytes?: number; totalBytes: number } };
      expect(page.chunk.totalBytes).toBe(expectedBytes);
      assembled += page.chunk.text;
      offset = page.chunk.nextOffsetBytes;
    }
    expect(JSON.parse(assembled)).toEqual(payload);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});
