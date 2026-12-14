import { describe, expect, test } from "bun:test";
import { z } from "zod";

import {
  action,
  actionName,
  grant,
  principalOf,
  record,
} from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { connect, connectAsOwner, createNiwa, tempHome, testClock } from "@niwa-labs/testing";

import {
  defineSlice,
  defineSource,
  defineUiModule,
  GLANCE_SLICE,
  SURFACE_CATALOG_ACTION,
  SURFACE_EXPLAIN_ACTION,
  SURFACE_READ_ACTION,
  SURFACE_RESOLVE_ACTION,
  SURFACE_SOURCE,
  surfaceLiveChannel,
  surfaces,
  target,
  UI_MODULE,
  view,
  type Change,
  type GlanceDoc,
  type ReadResult,
} from "../src/index.ts";

const STATUS_ACTION = actionName("niwa.host.status");

describe("surface acceptance criteria (Astra §2.12)", () => {
  test("10,000 sessions >64 cap: exact auth & scope BEFORE counting, zero leak in total/items/explain", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);

    interface SessionRow {
      readonly id: string;
      readonly root: string;
      readonly ownerPrincipal: string;
      readonly title: string;
    }

    // 10,000 sessions: first 9,990 belong to foreign principals/projects; last 10 (9990..9999) are authorized for repo-7!
    const allRows: SessionRow[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `s-${String(i).padStart(5, "0")}`,
      root: i >= 9_990 ? "repo-7" : "repo-secret",
      ownerPrincipal: i >= 9_990 ? "delegate-a" : "other-user",
      title: i >= 9_990 ? `Authorized session ${i}` : `Secret session ${i}`,
    }));

    const sessionsPlugin = plugin("mock-sessions", (api) => {
      const src = defineSource<string, SessionRow>({
        id: "sessions.rows",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_part, at) => ({ rows: allRows, rev: "v1", observedAt: at.at }),
        lookup: (keys, at) => ({
          rows: allRows.filter((r) => keys.includes(r.id)),
          rev: "v1",
          observedAt: at.at,
        }),
        visible: (auth, row) => {
          if (auth.isOwner) return row;
          if (String(auth.principal.id) === row.ownerPrincipal) return row;
          return null;
        },
      });
      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice<SessionRow>({
          id: "sessions.running",
          source: src,
          title: "Running sessions",
          project: (row) => ({
            id: `session/${row.id}`,
            subject: { kind: "session", id: row.id },
            severity: "info",
            short: row.id,
            title: row.title,
            origin: "system",
            measures: [],
            open: target.entity("session", row.id),
            commands: [],
            root: row.root,
          }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(
      sessionsPlugin,
      surfaces({
        roots: () => [{ id: "repo-7", path: "/tmp/repo-7", name: "repo-7", branch: "main" }],
        coalesceMs: 0,
      }),
    );
    await host.serve();

    const token = host.issueToken(principalOf("client", "delegate-a"), {
      grant: grant(["surface.read", "surface.explain"]),
    });
    const client = await connect({ home: home.path, id: "delegate-a", token });

    try {
      const res = (await client.call(SURFACE_READ_ACTION, {
        view: "repo",
        scope: { root: "repo-7" },
        maxItems: 1,
      })) as ReadResult<GlanceDoc>;

      expect(res.state).toBe("ok");
      if (res.state !== "ok") throw new Error("expected ok");
      const sec = res.value.sections.find((s) => s.id === "sessions");
      expect(sec).toBeDefined();
      expect(sec!.total).toBe(10); // Exact authorized count, NOT 64, NOT 10000!
      expect(sec!.items).toHaveLength(1);
      expect(sec!.items[0]!.id).toBe("session/s-09990");
      expect(JSON.stringify(res.value)).not.toContain("Secret session");
      expect(JSON.stringify(res.value)).not.toContain("repo-secret");

      const explained = await client.call(SURFACE_EXPLAIN_ACTION, {
        view: "repo",
        scope: { root: "repo-7" },
      });
      const expSec = explained.sections.find((s) => s.id === "sessions");
      expect(expSec?.visibleTotal).toBe(10);
      expect(JSON.stringify(explained)).not.toContain("repo-secret");
      expect(JSON.stringify(explained)).not.toContain("other-user");
    } finally {
      await client.close();
      await host.close();
    }
  });

  test("single-PR keyed invalidation updates PR 999 without re-reading PR 412, and >256 keys collapse to 1 reset", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);

    const PrChanged = record(
      "mock.pr.changed",
      z.object({ repo: z.string(), number: z.number().int(), ci: z.enum(["pass", "fail", "deleted"]) }),
    );
    const prStore = new Map<string, { repo: string; number: number; ci: "pass" | "fail" }>();
    for (let n = 401; n <= 450; n += 1) {
      prStore.set(`repo-7:${n}`, { repo: "repo-7", number: n, ci: "pass" });
    }
    prStore.set("repo-7:999", { repo: "repo-7", number: 999, ci: "pass" });

    let snapshotCalls = 0;
    const lookupBatches: Array<readonly (readonly [string, number])[]> = [];

    const forgePlugin = plugin("mock-forge", (api) => {
      api.declare(PrChanged);
      api.action(
        action("mock.pr.set", {
          description: "Update one PR status",
          input: z.object({ repo: z.string(), number: z.number().int(), ci: z.enum(["pass", "fail", "deleted"]) }),
          output: z.object({ ok: z.literal(true) }),
          recovery: "repeat",
          effect: "record",
          run: async (input, ctx) => {
            const key = `${input.repo}:${input.number}`;
            if (input.ci === "deleted") prStore.delete(key);
            else prStore.set(key, { repo: input.repo, number: input.number, ci: input.ci });
            await ctx.emit(PrChanged, input);
            return { ok: true as const };
          },
        }),
      );

      const src = defineSource<readonly [string, number], { repo: string; number: number; ci: "pass" | "fail" }>({
        id: "forge.prs.rows",
        key: (r) => [r.repo, r.number] as const,
        affected: (commit) => {
          const keys: Array<readonly [string, number]> = [];
          for (const rec of commit.records) {
            if (rec.type === PrChanged.name) {
              const d = rec.data as { repo: string; number: number };
              keys.push([d.repo, d.number] as const);
            }
          }
          return keys.length > 0 ? [{ kind: "keys", keys }] : [];
        },
        snapshot: (_part, at) => {
          snapshotCalls += 1;
          return { rows: [...prStore.values()], rev: `snap-${snapshotCalls}`, observedAt: at.at };
        },
        lookup: (keys, at) => {
          lookupBatches.push(keys);
          const rows = keys
            .map(([repo, num]) => prStore.get(`${repo}:${num}`))
            .filter((r): r is { repo: string; number: number; ci: "pass" | "fail" } => r !== undefined);
          return { rows, rev: `lu-${lookupBatches.length}`, observedAt: at.at };
        },
        visible: (_auth, r) => r,
      });

      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "forge.prs",
          source: src,
          project: (r) => ({
            id: `pr/${r.repo}/${r.number}`,
            subject: { kind: "pr", repo: r.repo, number: r.number },
            severity: r.ci === "fail" ? "act" : "info",
            short: `PR #${r.number} ${r.ci}`,
            title: `PR #${r.number} (${r.ci})`,
            origin: "external",
            measures: [],
            open: target.pr(r.repo, r.number),
            commands: [],
            root: r.repo,
          }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(forgePlugin, surfaces({ coalesceMs: 50 }));
    await host.serve();
    const owner = await connectAsOwner(home.path);

    try {
      expect(snapshotCalls).toBe(1);
      expect(lookupBatches).toHaveLength(0);

      // Update ONLY PR 999
      await owner.call(actionName("mock.pr.set"), { repo: "repo-7", number: 999, ci: "fail" });
      // Advance past 50ms coalescing window
      await clock.advance(60);
      await Bun.sleep(10);

      expect(snapshotCalls).toBe(1); // NO full reload!
      expect(lookupBatches).toHaveLength(1);
      expect(lookupBatches[0]).toEqual([["repo-7", 999]]); // PR 412 NEVER re-read!

      const doc1 = await owner.call(SURFACE_READ_ACTION, { view: "ship" });
      expect(doc1.state).toBe("ok");
      if (doc1.state === "ok") {
        const prs = doc1.value.sections.find((s) => s.id === "prs")!;
        expect(prs.total).toBe(51);
        expect(prs.items[0]!.id).toBe("pr/repo-7/999"); // Ranked first due to severity "act"!
        expect(prs.items[0]!.short).toBe("PR #999 fail");
      }

      // Deleting PR 999 (absent from lookup) removes it from partition
      await owner.call(actionName("mock.pr.set"), { repo: "repo-7", number: 999, ci: "deleted" });
      await clock.advance(60);
      await Bun.sleep(10);

      const doc2 = await owner.call(SURFACE_READ_ACTION, { view: "ship" });
      expect(doc2.state).toBe("ok");
      if (doc2.state === "ok") {
        const prs = doc2.value.sections.find((s) => s.id === "prs")!;
        expect(prs.total).toBe(50);
        expect(prs.items.some((i) => i.id === "pr/repo-7/999")).toBe(false);
      }

      // >256 dirty keys in one coalescing window collapses to a single partition reset (snapshot)
      const lookupsBefore = lookupBatches.length;
      const snapsBefore = snapshotCalls;
      for (let i = 1000; i < 1260; i += 1) {
        await owner.call(actionName("mock.pr.set"), { repo: "repo-7", number: i, ci: "pass" });
      }
      await clock.advance(60);
      await Bun.sleep(10);

      expect(snapshotCalls).toBe(snapsBefore + 1);
      expect(lookupBatches.length).toBe(lookupsBefore); // Reset skipped per-key lookup!
    } finally {
      await owner.close();
      await host.close();
    }
  });

  test("1,000 surface.read calls across 20 clients add 0 rows to journal.db while preserving denial audits & non-snapshot read ops", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);
    let sourceSnapshots = 0;

    const demoPlugin = plugin("demo", (api) => {
      const src = defineSource<string, { id: string }>({
        id: "demo.rows",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_part, at) => {
          sourceSnapshots += 1;
          return { rows: [{ id: "one" }], rev: "r1", observedAt: at.at };
        },
        lookup: (_keys, at) => ({ rows: [{ id: "one" }], rev: "r1", observedAt: at.at }),
        visible: (_auth, r) => r,
      });
      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "sessions.running",
          source: src,
          project: (r) => ({
            id: `demo/${r.id}`,
            subject: { kind: "session", id: r.id },
            severity: "info",
            short: "Active 1",
            title: "Active 1",
            origin: "system",
            measures: [],
            open: target.entity("session", r.id),
            commands: [],
          }),
        }),
      );
      // Regular `effect: "read"` action WITHOUT `snapshotRead: true`
      api.action(
        action("demo.regular.read", {
          description: "Normal read action (not snapshotRead)",
          input: z.object({}),
          output: z.object({ ok: z.literal(true) }),
          recovery: "repeat",
          effect: "read",
          run: () => ({ ok: true as const }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(demoPlugin, surfaces({ coalesceMs: 0 }));
    await host.serve();

    // Create 20 clients with `surface.read` grant
    const clients = await Promise.all(
      Array.from({ length: 20 }, async (_, idx) => {
        const tok = host.issueToken(principalOf("client", `watcher-${idx}`), {
          grant: grant(["surface.read", "demo.regular.read"]),
        });
        return connect({ home: home.path, id: `watcher-${idx}`, token: tok });
      }),
    );

    // Unauthorized client without `surface.read`
    const deniedTok = host.issueToken(principalOf("client", "blocked"), {
      grant: grant(["demo.regular.read"]),
    });
    const deniedClient = await connect({ home: home.path, id: "blocked", token: deniedTok });

    const countJournalRows = (): number => {
      const row = host.db.sqlite.query("SELECT COUNT(*) as n FROM records").get() as { n: number };
      return row.n;
    };

    try {
      const rowsBefore = countJournalRows();
      const snapshotsBefore = sourceSnapshots;

      // 20 clients × 50 reads = 1,000 `surface.read` calls (including calls with explicit `operation` keys and `ifStamp`!)
      let unchangedCount = 0;
      await Promise.all(
        clients.map(async (c, cIdx) => {
          let lastStamp: { epoch: string; policy: string; rev: string; validUntil?: number } | undefined;
          for (let i = 0; i < 50; i += 1) {
            const res = await c.call(
              SURFACE_READ_ACTION,
              { view: "line", ...(lastStamp ? { ifStamp: lastStamp } : {}) },
              { operation: `op-${cIdx}-${i}` },
            );
            if (res.state === "ok") {
              lastStamp = res.stamp;
              expect(res.stamp.validUntil).toBeDefined();
              expect(res.stamp.validUntil! - clock.now()).toBeLessThanOrEqual(30_000);
            } else if (res.state === "unchanged") {
              unchangedCount += 1;
              lastStamp = res.stamp;
            }
          }
        }),
      );

      expect(unchangedCount).toBeGreaterThanOrEqual(980);
      // ZERO rows added to journal.db across 1,000 calls!
      expect(countJournalRows()).toBe(rowsBefore);
      // ZERO source re-reads proportional to frames!
      expect(sourceSnapshots).toBe(snapshotsBefore);

      // Unauthorized `surface.read` IS still denied and audited in journal.db
      await expect(deniedClient.call(SURFACE_READ_ACTION, { view: "line" })).rejects.toThrow();
      const rowsAfterDenial = countJournalRows();
      expect(rowsAfterDenial).toBe(rowsBefore + 1);

      // A normal `effect: "read"` action with `operation` STILL journals CallOperations (proving snapshotRead is NOT inferred from effect:"read")
      await clients[0]!.call(actionName("demo.regular.read"), {}, { operation: "regular-op-1" });
      expect(countJournalRows()).toBeGreaterThan(rowsAfterDenial);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      await deniedClient.close();
      await host.close();
    }
  });

  test("grant revocation immediately purges cache, emits scoped live notice, and blocks further reads", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);

    const p = plugin("secret-domain", (api) => {
      const src = defineSource<string, { id: string; secret: string }>({
        id: "secret.rows",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_part, at) => ({
          rows: [{ id: "1", secret: "classified-payload" }],
          rev: "s1",
          observedAt: at.at,
        }),
        lookup: (_k, at) => ({ rows: [], rev: "s1", observedAt: at.at }),
        visible: (auth, r) => (auth.canCall("secret.view") ? r : null),
      });
      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "requests.open",
          source: src,
          project: (r) => ({
            id: `secret/${r.id}`,
            subject: { kind: "request", id: r.id },
            decisionKey: `request:${r.id}`,
            severity: "act",
            short: r.secret,
            title: r.secret,
            origin: "system",
            measures: [],
            open: target.entity("request", r.id),
            commands: [],
          }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(p, surfaces({ coalesceMs: 0 }));
    await host.serve();

    const owner = await connectAsOwner(home.path);
    const subj = principalOf("session", "s-temp");
    const tok = host.issueToken(subj, {
      grant: grant(["surface.read", "secret.view"]),
    });
    const sessionClient = await connect({ home: home.path, id: "s-temp", token: tok });

    const liveFrames: unknown[] = [];
    const liveSub = host.live.subscribe(surfaceLiveChannel(subj));
    const drain = (async () => {
      for await (const frame of liveSub) {
        liveFrames.push(frame.data);
        if ((frame.data as { revoked?: boolean }).revoked === true) break;
      }
    })();

    try {
      const r1 = await sessionClient.call(SURFACE_READ_ACTION, { view: "inbox" });
      expect(r1.state).toBe("ok");
      if (r1.state !== "ok") throw new Error("expected ok");
      expect(r1.value.sections[0]!.items[0]!.title).toBe("classified-payload");

      // Narrow grant: remove `secret.view`, keep `surface.read`
      await owner.call(actionName("access.grant.change"), {
        principal: subj,
        rules: ["surface.read"],
      });

      // Wait briefly for live frame
      await Promise.race([drain, Bun.sleep(100)]);
      expect(liveFrames.some((f) => (f as { revoked?: boolean }).revoked === true)).toBe(true);

      // Re-reading with old `ifStamp` MUST NOT return unchanged; secret payload is gone!
      const r2 = await sessionClient.call(SURFACE_READ_ACTION, {
        view: "inbox",
        ifStamp: r1.stamp,
      });
      expect(r2.state).toBe("ok");
      if (r2.state === "ok") {
        expect(r2.stamp.policy).not.toBe(r1.stamp.policy);
        expect(JSON.stringify(r2.value)).not.toContain("classified-payload");
      }

      // Fully revoke grant -> surface.read is immediately denied!
      await owner.call(actionName("access.grant.close"), {
        principal: subj,
        reason: "revoked in test",
      });
      await expect(sessionClient.call(SURFACE_READ_ACTION, { view: "inbox" })).rejects.toThrow();
    } finally {
      await liveSub.return?.();
      await sessionClient.close();
      await owner.close();
      await host.close();
    }
  });

  test("decisionKey deduplication merges cross-domain refs and NEVER merges by identical text; in-memory listen() updates with 0 journal writes", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);
    let poolCooling = true;
    let poolGen = 1;
    let emitPoolChange: ((change: Change<string>, gen: number) => void) | undefined;

    const multiDomain = plugin("multi", (api) => {
      const reqSrc = defineSource<string, { id: string; text: string; dk?: string }>({
        id: "req.src",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_p, at) => ({
          rows: [
            { id: "req-88", text: "Approve branch push", dk: "request:req-88" },
            { id: "dup-text-1", text: "Build failed" },
            { id: "dup-text-2", text: "Build failed" },
          ],
          rev: "r1",
          observedAt: at.at,
        }),
        lookup: (_k, at) => ({ rows: [], rev: "r1", observedAt: at.at }),
        visible: (_a, r) => r,
      });
      const swarmSrc = defineSource<string, { id: string; reqId: string }>({
        id: "swarm.src",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_p, at) => ({
          rows: [{ id: "m-1", reqId: "req-88" }],
          rev: "s1",
          observedAt: at.at,
        }),
        lookup: (_k, at) => ({ rows: [], rev: "s1", observedAt: at.at }),
        visible: (_a, r) => r,
      });
      const poolSrc = defineSource<string, { id: string; cooling: boolean }>({
        id: "pool.src",
        key: (r) => r.id,
        affected: () => [],
        snapshot: (_p, at) => ({
          rows: [{ id: "main", cooling: poolCooling }],
          rev: `g${poolGen}`,
          observedAt: at.at,
        }),
        lookup: (_k, at) => ({
          rows: [{ id: "main", cooling: poolCooling }],
          rev: `g${poolGen}`,
          observedAt: at.at,
        }),
        listen: (emit) => {
          emitPoolChange = emit;
          return () => {
            emitPoolChange = undefined;
          };
        },
        generation: () => poolGen,
        visible: (_a, r) => r,
      });

      api.offer(SURFACE_SOURCE, reqSrc);
      api.offer(SURFACE_SOURCE, swarmSrc);
      api.offer(SURFACE_SOURCE, poolSrc);

      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "requests.open",
          source: reqSrc,
          project: (r) => ({
            id: `req/${r.id}`,
            subject: { kind: "request", id: r.id },
            ...(r.dk ? { decisionKey: r.dk } : {}),
            severity: "act",
            short: r.text,
            title: r.text,
            origin: "agent",
            measures: [],
            open: target.entity("request", r.id),
            commands: [],
          }),
        }),
      );
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "swarm.decisions",
          source: swarmSrc,
          project: (r) => ({
            id: `swarm/${r.id}`,
            subject: { kind: "mission", id: r.id },
            decisionKey: `request:${r.reqId}`,
            severity: "act",
            short: "Mission waiting",
            title: "Mission m-1 waiting on owner approval",
            origin: "system",
            measures: [],
            open: target.entity("mission", r.id),
            commands: [],
          }),
        }),
      );
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "pools.cooling",
          source: poolSrc,
          project: (r) => ({
            id: `pool/${r.id}`,
            subject: { kind: "pool", id: r.id },
            severity: r.cooling ? "notice" : "quiet",
            short: r.cooling ? "Pool cooling" : "Pool ready",
            title: r.cooling ? "Pool cooling" : "Pool ready",
            origin: "system",
            measures: [],
            open: target.screen("host.diagnostics"),
            commands: [],
          }),
        }),
      );
      api.offer(
        UI_MODULE,
        defineUiModule({
          id: "forge-mock",
          entry: "/virtual/forge.tsx",
          screens: [
            {
              id: "forge.pr",
              title: "Pull Request",
              params: z.object({}),
              owns: "pr",
              layouts: ["full", "pane"],
              commands: ["forge.pr.merge"],
            },
            {
              id: "evidence.pr",
              title: "Evidence Gates",
              params: z.object({}),
              layouts: ["full"],
              commands: [],
            },
          ],
          related: [{ kind: "pr", section: "evidence", title: "Evidence", screen: "evidence.pr" }],
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(
      multiDomain,
      surfaces({
        coalesceMs: 0,
        views: {
          "broken-when": view({
            sections: [
              {
                id: "bad",
                title: "Bad",
                select: ["requests.open"],
                when: () => {
                  throw new Error("boom");
                },
              },
              { id: "good", title: "Good", select: ["pools.cooling"] },
            ],
          }),
        },
      }),
    );
    await host.serve();
    const owner = await connectAsOwner(home.path);

    try {
      // 1. decisionKey merges req-88 + swarm m-1 into 1 item with related ref; identical-text items stay separate (total = 3)!
      const inbox = await owner.call(SURFACE_READ_ACTION, { view: "inbox" });
      expect(inbox.state).toBe("ok");
      if (inbox.state === "ok") {
        const queue = inbox.value.sections.find((s) => s.id === "queue")!;
        expect(queue.total).toBe(3); // 1 merged decision + 2 identical-text items
        const merged = queue.items.find((i) => i.decisionKey === "request:req-88")!;
        expect(merged.subject).toEqual({ kind: "request", id: "req-88" });
        expect(merged.related).toEqual([{ kind: "mission", id: "m-1" }]);
      }

      // 2. In-memory listen() updates pool cooldown with ZERO journal writes!
      const seqBefore = (await owner.call(STATUS_ACTION, {}) as { seq: number }).seq;
      poolCooling = false;
      poolGen += 1;
      emitPoolChange!({ kind: "keys", keys: ["main"] }, poolGen);
      await Bun.sleep(10);

      const seqAfter = (await owner.call(STATUS_ACTION, {}) as { seq: number }).seq;
      expect(seqAfter).toBe(seqBefore);
      const ops = await owner.call(SURFACE_READ_ACTION, { view: "ops" });
      expect(ops.state).toBe("ok");
      if (ops.state === "ok") {
        const poolsSec = ops.value.sections.find((s) => s.id === "pools")!;
        expect(poolsSec.items[0]!.short).toBe("Pool ready");
      }

      // 3. Callback error isolation: throwing `when()` hides only broken section!
      const isolated = await owner.call(SURFACE_READ_ACTION, { view: "broken-when" });
      expect(isolated.state).toBe("ok");
      if (isolated.state === "ok") {
        expect(isolated.value.sections.map((s) => s.id)).toEqual(["good"]);
      }

      // 4. `surface.resolve` resolves PR target + related evidence section + compact fallback + niwa-*.localhost webUrl!
      const { mkdirSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      mkdirSync(join(home.path, "run"), { recursive: true });
      writeFileSync(
        join(home.path, "run", "web.json"),
        JSON.stringify({ origin: "http://niwa-a1b2c3d4e5f60789.localhost:8787", path: "/", pid: process.pid }),
      );
      const resolved = await owner.call(SURFACE_RESOLVE_ACTION, {
        target: "niwa://entity/pr/repo-7/412?section=evidence",
        layout: "card",
      });
      expect(resolved.found).toBe(true);
      expect(resolved.screen?.screenId).toBe("forge.pr");
      expect(resolved.webUrl).toBe(
        "http://niwa-a1b2c3d4e5f60789.localhost:8787/?target=niwa%3A%2F%2Fentity%2Fpr%2Frepo-7%2F412%3Fsection%3Devidence",
      );
      expect(resolved.related).toEqual([
        { moduleId: "forge-mock", section: "evidence", title: "Evidence", screenId: "evidence.pr" },
      ]);
      expect(resolved.fallback).toBeDefined(); // Because `forge.pr` supports full/pane, not card!
      expect(resolved.openCommand).toBe("niwa open 'niwa://entity/pr/repo-7/412?section=evidence'");

      // 5. `surface.catalog` includes built-in `host` module + domain `forge-mock` module
      const cat = await owner.call(SURFACE_CATALOG_ACTION, {});
      expect(cat.nav).toEqual(["home", "inbox", "work", "apps"]);
      expect(cat.modules.map((m) => m.id)).toContain("host");
      expect(cat.modules.map((m) => m.id)).toContain("forge-mock");
    } finally {
      await owner.close();
      await host.close();
    }
  });

  test("async cold-miss deduplicates concurrent loads to 1 snapshot, nextChangeAt expires cache, and access.denials never leaks across principals", async () => {
    const home = await tempHome();
    const clock = testClock(1_700_000_000_000);
    let slowSnaps = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const slowPlugin = plugin("slow-domain", (api) => {
      const src = defineSource<string, { id: string; dueAt: number }>({
        id: "slow.rows",
        warmPartitions: [], // Do NOT pre-warm — force on-demand cold miss!
        key: (r) => r.id,
        affected: () => [],
        snapshot: async (_part, at) => {
          slowSnaps += 1;
          await slowGate;
          return {
            rows: [{ id: "t-1", dueAt: at.at + 5_000 }],
            rev: "s1",
            observedAt: at.at,
          };
        },
        lookup: (_k, at) => ({ rows: [], rev: "s1", observedAt: at.at }),
        visible: (_auth, r) => r,
        nextChangeAt: (row) => row.dueAt,
      });
      api.offer(SURFACE_SOURCE, src);
      api.offer(
        GLANCE_SLICE,
        defineSlice({
          id: "timers.next",
          source: src,
          project: (r, ctx) => ({
            id: `timer/${r.id}`,
            subject: { kind: "timer", id: r.id },
            severity: ctx.now >= r.dueAt ? "urgent" : "info",
            short: ctx.now >= r.dueAt ? "Overdue" : "Upcoming",
            title: ctx.now >= r.dueAt ? "Overdue timer" : "Upcoming timer",
            origin: "system",
            measures: [{ kind: "time", at: r.dueAt, meaning: "due" }],
            open: target.entity("timer", r.id),
            commands: [],
            nextChangeAt: r.dueAt,
          }),
        }),
      );
    });

    const host = createNiwa({ home: home.path, database: ":memory:", clock });
    host.use(
      slowPlugin,
      surfaces({
        coalesceMs: 0,
        views: {
          "timer-only": view({ sections: [{ id: "timers", title: "Timers", select: ["timers.next"] }] }),
        },
      }),
    );
    await host.serve();

    const owner = await connectAsOwner(home.path);
    const aliceTok = host.issueToken(principalOf("client", "alice"), {
      grant: grant(["surface.read"]),
    });
    const bobTok = host.issueToken(principalOf("client", "bob"), {
      grant: grant(["surface.read"]),
    });
    const alice = await connect({ home: home.path, id: "alice", token: aliceTok });
    const bob = await connect({ home: home.path, id: "bob", token: bobTok });

    try {
      // 1. 10 parallel cold reads trigger ONLY 1 snapshot and return `unavailable` with retryAfterMs!
      const coldResults = await Promise.all(
        Array.from({ length: 10 }, () => owner.call(SURFACE_READ_ACTION, { view: "timer-only" })),
      );
      expect(slowSnaps).toBe(1);
      for (const r of coldResults) {
        expect(r.state).toBe("unavailable");
      }

      // Release snapshot and read again -> fresh "Upcoming"
      releaseSlow();
      await Bun.sleep(10);
      const warm1 = await owner.call(SURFACE_READ_ACTION, { view: "timer-only" });
      expect(warm1.state).toBe("ok");
      if (warm1.state === "ok") {
        expect(warm1.value.sections[0]!.items[0]!.short).toBe("Upcoming");
        expect(warm1.value.sections[0]!.items[0]!.severity).toBe("info");
      }

      // 2. Advance clock past `nextChangeAt` (5_000ms) with ZERO commits -> cache expires & urgency escalates!
      await clock.advance(6_000);
      const warm2 = await owner.call(SURFACE_READ_ACTION, {
        view: "timer-only",
        ifStamp: warm1.state === "ok" ? warm1.stamp : undefined,
      });
      expect(warm2.state).toBe("ok");
      if (warm2.state === "ok") {
        expect(warm2.value.sections[0]!.items[0]!.short).toBe("Overdue");
        expect(warm2.value.sections[0]!.items[0]!.severity).toBe("urgent");
      }

      // 3. Trigger a denial for alice -> owner and alice see it; bob NEVER sees alice's denial!
      await expect(alice.call(STATUS_ACTION, {})).rejects.toThrow();
      await Bun.sleep(10);
      const ownerOps = await owner.call(SURFACE_READ_ACTION, { view: "ops" });
      const aliceOps = await alice.call(SURFACE_READ_ACTION, { view: "ops" });
      const bobOps = await bob.call(SURFACE_READ_ACTION, { view: "ops" });

      expect(JSON.stringify(ownerOps)).toContain("alice");
      expect(JSON.stringify(aliceOps)).toContain("alice");
      expect(JSON.stringify(bobOps)).not.toContain("alice");
    } finally {
      await alice.close();
      await bob.close();
      await owner.close();
      await host.close();
    }
  });
});
