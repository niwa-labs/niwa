import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { action, actionName, grant, principalOf } from "@niwa-labs/core";
import { connect, STATUS_ACTION } from "@niwa-labs/client";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";

describe("minimal host status and snapshotRead contract", () => {
  test("0-plugin host serves minimal status cleanly without surface and without calling summarize()", async () => {
    const home = await tempHome();
    const host = createNiwa({ home: home.path, database: ":memory:" });
    await host.serve();
    const owner = await connectAsOwner(home.path);
    const limitedTok = host.issueToken(principalOf("client", "guest"), { grant: grant(["access.mine"]) });
    const limited = await connect({ home: home.path, id: "guest", token: limitedTok });

    try {
      const status = (await owner.call(STATUS_ACTION, {})) as {
        pid: number;
        version: string;
        uptimeMs: number;
        health: string;
        seq: number;
        pluginCount: number;
        plugins: unknown[];
      };
      expect(status.pid).toBe(process.pid);
      expect(typeof status.version).toBe("string");
      expect(status.uptimeMs).toBeGreaterThanOrEqual(0);
      expect(status.health).toBe("ok");
      expect(status.pluginCount).toBe(0);
      expect(status.plugins).toEqual([]);

      // Non-owner MUST be denied (never silently upgraded to owner!)
      await expect(limited.call(STATUS_ACTION, {})).rejects.toThrow();
    } finally {
      await limited.close();
      await owner.close();
      await host.close();
    }
  });

  test("base status never calls plugin summarize(); detail:\"full\" isolates throwing summarize() with age & error", async () => {
    const home = await tempHome();
    let okCalls = 0;
    let shouldFail = false;

    const host = createNiwa({ home: home.path, database: ":memory:" });
    host.use(
      plugin("healthy-p", (api) => {
        api.summarize(() => {
          okCalls += 1;
          return { items: 7 };
        });
      }),
      plugin("flaky-p", (api) => {
        api.summarize(() => {
          if (shouldFail) throw new Error("counter backend crashed");
          return { ok: 1 };
        });
      }),
    );
    await host.serve();
    const owner = await connectAsOwner(home.path);

    try {
      const base = (await owner.call(STATUS_ACTION, {})) as { pluginCount: number; plugins: unknown[] };
      expect(base.pluginCount).toBe(2);
      expect(base.plugins).toEqual([]);
      expect(okCalls).toBe(0); // Base status executed ZERO plugin summarize() callbacks!

      // First detail:"full" succeeds for both
      const full1 = (await owner.call(STATUS_ACTION, { detail: "full" })) as {
        plugins: Array<{ name: string; summary?: Record<string, number>; summaryAgeMs?: number; summaryError?: string }>;
      };
      expect(okCalls).toBe(1);
      expect(full1.plugins.find((p) => p.name === "flaky-p")?.summary).toEqual({ ok: 1 });
      expect(full1.plugins.find((p) => p.name === "flaky-p")?.summaryError).toBeUndefined();

      // Now flaky-p fails: host status still succeeds and retains last good counts + summaryError!
      shouldFail = true;
      const full2 = (await owner.call(STATUS_ACTION, { detail: "full" })) as {
        plugins: Array<{ name: string; summary?: Record<string, number>; summaryAgeMs?: number; summaryError?: string }>;
      };
      expect(full2.plugins.find((p) => p.name === "healthy-p")?.summary).toEqual({ items: 7 });
      const flaky = full2.plugins.find((p) => p.name === "flaky-p")!;
      expect(flaky.summary).toEqual({ ok: 1 });
      expect(flaky.summaryError).toContain("counter backend crashed");
      expect(typeof flaky.summaryAgeMs).toBe("number");
    } finally {
      await owner.close();
      await host.close();
    }
  });

  test("snapshotRead validates definition constraints, forbids emit/write tx, and skips operation journaling", async () => {
    expect(() =>
      action("bad.snapshot", {
        description: "Invalid snapshotRead on write",
        input: z.object({}),
        output: z.object({}),
        recovery: "repeat",
        effect: "write",
        snapshotRead: true,
        run: () => ({}),
      }),
    ).toThrow(/snapshotRead requires effect "read" and recovery "repeat"/);

    const home = await tempHome();
    const host = createNiwa({ home: home.path, database: ":memory:" });
    host.use(
      plugin("snap-test", (api) => {
        api.action(
          action("snap.ok", {
            description: "Valid snapshot read",
            input: z.object({}),
            output: z.object({ v: z.number() }),
            recovery: "repeat",
            effect: "read",
            snapshotRead: true,
            run: () => ({ v: 42 }),
          }),
        );
        api.action(
          action("snap.illegal.tx", {
            description: "Snapshot read illegally attempting write transaction",
            input: z.object({}),
            output: z.object({}),
            recovery: "repeat",
            effect: "read",
            snapshotRead: true,
            run: (_input, ctx) => {
              ctx.db.transaction(() => ({}));
              return {};
            },
          }),
        );
      }),
    );
    await host.serve();
    const owner = await connectAsOwner(home.path);

    try {
      const countRows = () => (host.db.sqlite.query("SELECT COUNT(*) as n FROM records").get() as { n: number }).n;
      const before = countRows();
      const ans = await owner.call(actionName("snap.ok"), {}, { operation: "op-no-journal" });
      expect(ans).toEqual({ v: 42 });
      expect(countRows()).toBe(before);

      await expect(owner.call(actionName("snap.illegal.tx"), {})).rejects.toThrow(/may not open a write transaction/);
    } finally {
      await owner.close();
      await host.close();
    }
  });
});
