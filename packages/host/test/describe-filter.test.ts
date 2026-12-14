import { expect, test } from "bun:test";
import { z } from "zod";

import { DESCRIBE_ACTION, STATUS_ACTION, connect } from "@niwa-labs/client";
import {
  LiteHostError,
  connectLite,
  livingHolderPid,
  tokenOfLite,
} from "@niwa-labs/client/lite";
import { CallError, action, actionName, grant, principalOf, record } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";

test("targeted describe({ action, plugin, parts }) filters wire and host calls with stable catalog digest", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });

  const AlphaRecord = record("alpha.event", z.object({ id: z.string() }), { open: true });
  const BetaRecord = record("beta.event", z.object({ ok: z.boolean() }), { open: true });
  const dynPing = action("dyn.ping", {
    description: "Dynamic ping.",
    input: z.object({ msg: z.string() }),
    output: z.object({ reply: z.string() }),
    recovery: "repeat",
    effect: "read",
    run: ({ msg }) => ({ reply: msg }),
  });

  host.use(
    plugin(
      "alpha",
      (api) => {
        api.declare(AlphaRecord);
        api.action(
          action("alpha.one", {
            description: "First alpha action.",
            input: z.object({ name: z.string() }),
            output: z.object({ greeted: z.string() }),
            recovery: "repeat",
            effect: "read",
            run: ({ name }) => ({ greeted: `hi ${name}` }),
          }),
        );
        api.action(
          action("alpha.two", {
            description: "Second alpha action.",
            input: z.object({ count: z.number().int() }),
            output: z.object({ doubled: z.number().int() }),
            recovery: "repeat",
            effect: "read",
            run: ({ count }) => ({ doubled: count * 2 }),
          }),
        );
        api.catalog(() => [dynPing]);
      },
      { summary: "Alpha test plugin", skill: "niwa-alpha" },
    ),
    plugin(
      "beta",
      (api) => {
        api.declare(BetaRecord);
        api.action(
          action("beta.run", {
            description: "Run beta work.",
            input: z.object({ target: z.string() }),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "write",
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary: "Beta test plugin" },
    ),
  );

  await host.serve();
  const owner = await connectAsOwner(home.path);
  const ownerToken = tokenOfLite(home.path);
  const lite = await connectLite({ home: home.path, id: "lite-filter", token: ownerToken });
  const scopedToken = host.issueToken(principalOf("session", "scoped"), {
    grant: grant(["alpha.one", "niwa.describe"]),
  });
  const scoped = await connect({ home: home.path, id: "scoped", token: scopedToken });

  try {
    const full = await owner.describe();
    expect(full.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(full.actions.length).toBeGreaterThan(5);
    expect(full.types.length).toBe(2);

    // 1. Single action + parts: ["input"] over full client and lite client.
    const oneClient = await owner.describe({ action: "alpha.one", parts: ["input"] });
    expect(oneClient.actions).toHaveLength(1);
    expect(oneClient.actions[0]?.name).toBe("alpha.one");
    expect(oneClient.actions[0]?.input).toMatchObject({ type: "object", required: ["name"] });
    expect("output" in (oneClient.actions[0] ?? {})).toBe(false);
    expect(oneClient.types).toEqual([]);
    expect(oneClient.plugins).toEqual([{ name: "alpha", summary: "Alpha test plugin", skill: "niwa-alpha" }]);
    expect(oneClient.digest).toBe(full.digest);

    const oneLite = await lite.describe({ action: "alpha.one", parts: ["input"] });
    expect(oneLite).toEqual(oneClient);

    // 2. Dynamic catalog action lookup by exact action name.
    const oneDyn = await owner.describe({ action: "dyn.ping", parts: ["input"] });
    expect(oneDyn.actions).toHaveLength(1);
    expect(oneDyn.actions[0]?.name).toBe("dyn.ping");
    expect(oneDyn.actions[0]?.plugin).toBe("alpha");
    expect("output" in (oneDyn.actions[0] ?? {})).toBe(false);
    expect(oneDyn.digest).toBe(full.digest);

    // 3. Absent action returns empty actions: [] without throwing (even for arbitrary strings).
    const absent = await owner.describe({ action: "does.not.exist", parts: ["input"] });
    expect(absent.actions).toEqual([]);
    expect(absent.types).toEqual([]);
    expect(absent.plugins).toEqual([]);
    expect(absent.digest).toBe(full.digest);

    const weird = await owner.describe({ action: "not/a valid action", parts: ["input"] });
    expect(weird.actions).toEqual([]);

    // 4. Filter by plugin (omitting parts = full schemas for that plugin's actions + record types).
    const byPlugin = await owner.describe({ plugin: "alpha" });
    expect(byPlugin.actions.map((a) => String(a.name))).toEqual(["alpha.one", "alpha.two", "dyn.ping"]);
    expect(byPlugin.actions.every((a) => a.input !== undefined && a.output !== undefined)).toBe(true);
    expect(byPlugin.types.map((t) => String(t.name))).toEqual(["alpha.event"]);
    expect(byPlugin.plugins).toEqual([{ name: "alpha", summary: "Alpha test plugin", skill: "niwa-alpha" }]);
    expect(byPlugin.digest).toBe(full.digest);

    // 5. Filter by plugin + parts: ["input"] omits output and types.
    const pluginInputOnly = await owner.describe({ plugin: "beta", parts: ["input"] });
    expect(pluginInputOnly.actions.map((a) => String(a.name))).toEqual(["beta.run"]);
    expect(pluginInputOnly.actions[0]?.input).toBeDefined();
    expect("output" in (pluginInputOnly.actions[0] ?? {})).toBe(false);
    expect(pluginInputOnly.types).toEqual([]);
    expect(pluginInputOnly.plugins).toEqual([{ name: "beta", summary: "Beta test plugin" }]);

    // 6. Action + mismatched plugin returns empty actions.
    const mismatch = await owner.describe({ action: "alpha.one", plugin: "beta", parts: ["input"] });
    expect(mismatch.actions).toEqual([]);
    expect(mismatch.plugins).toEqual([]);

    // 7. parts: ["output"], parts: ["records"], and parts: [].
    const outputOnly = await owner.describe({ action: "alpha.one", parts: ["output"] });
    expect("input" in (outputOnly.actions[0] ?? {})).toBe(false);
    expect(outputOnly.actions[0]?.output).toMatchObject({ type: "object", required: ["greeted"] });
    expect(outputOnly.types).toEqual([]);

    const recordsOnly = await owner.describe({ plugin: "beta", parts: ["records"] });
    expect(recordsOnly.actions).toHaveLength(1);
    expect("input" in (recordsOnly.actions[0] ?? {})).toBe(false);
    expect("output" in (recordsOnly.actions[0] ?? {})).toBe(false);
    expect(recordsOnly.types.map((t) => String(t.name))).toEqual(["beta.event"]);

    const metaOnly = await owner.describe({ parts: [] });
    expect(metaOnly.actions.length).toBe(full.actions.length);
    expect(metaOnly.actions.every((a) => !("input" in a) && !("output" in a))).toBe(true);
    expect(metaOnly.types).toEqual([]);
    expect(metaOnly.plugins).toEqual(full.plugins);
    expect(metaOnly.digest).toBe(full.digest);

    // 8. Scoped wire describe still resolves non-granted actions (so CLI gets grant denial, not "no such action")
    // while keeping plugins filtered by caller grants.
    const scopedTargeted = await scoped.describe({ action: "beta.run", parts: ["input"] });
    expect(scopedTargeted.actions).toHaveLength(1);
    expect(scopedTargeted.actions[0]?.name).toBe("beta.run");
    expect(scopedTargeted.plugins).toEqual([]);

    // 9. niwa.describe action (DESCRIBE_ACTION) supports action, plugin, parts, and returns matching digest.
    const actionSingle = (await owner.call(DESCRIBE_ACTION, {
      action: "alpha.one",
      parts: ["input"],
    })) as {
      actions: Array<{ name: string; input?: unknown; output?: unknown }>;
      types?: unknown;
      total: number;
      digest?: string;
    };
    expect(actionSingle.actions).toHaveLength(1);
    expect(actionSingle.actions[0]?.name).toBe("alpha.one");
    expect(actionSingle.actions[0]?.input).toBeDefined();
    expect(actionSingle.actions[0]?.output).toBeUndefined();
    expect(actionSingle.types).toBeUndefined();
    expect(actionSingle.total).toBe(1);
    expect(actionSingle.digest).toBe(full.digest);

    const actionMissing = (await owner.call(DESCRIBE_ACTION, {
      action: "nope.missing",
      parts: ["input"],
    })) as { actions: unknown[]; total: number; digest?: string };
    expect(actionMissing.actions).toEqual([]);
    expect(actionMissing.total).toBe(0);
    expect(actionMissing.digest).toBe(full.digest);

    const actionByPlugin = (await owner.call(DESCRIBE_ACTION, {
      plugin: "alpha",
      parts: ["input", "records"],
    })) as {
      actions: Array<{ name: string; input?: unknown; output?: unknown }>;
      types?: Array<{ name: string; schema?: unknown }>;
      plugins?: Array<{ name: string }>;
      digest?: string;
    };
    expect(actionByPlugin.actions.map((a) => a.name)).toEqual(["alpha.one", "alpha.two", "dyn.ping"]);
    expect(actionByPlugin.actions.every((a) => a.input !== undefined && a.output === undefined)).toBe(true);
    expect(actionByPlugin.types?.map((t) => t.name)).toEqual(["alpha.event"]);
    expect(actionByPlugin.plugins?.map((p) => p.name)).toEqual(["alpha"]);
    expect(actionByPlugin.digest).toBe(full.digest);

    // Restricted caller on niwa.describe action still respects grant filtering.
    const scopedActionDesc = (await scoped.call(DESCRIBE_ACTION, {
      action: "beta.run",
      parts: ["input"],
    })) as { actions: unknown[] };
    expect(scopedActionDesc.actions).toEqual([]);
  } finally {
    await scoped.close();
    await lite.close();
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("describe({ action, parts: ['input'] }) skips compiling other 380 actions, output schemas, and 216 record schemas", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });

  let targetInputCompiled = 0;
  let targetOutputCompiled = 0;
  let decoyInputCompiled = 0;
  let decoyOutputCompiled = 0;
  let decoyRecordCompiled = 0;

  host.use(
    plugin("bulk", (api) => {
      api.action(
        action("target.exec", {
          description: "Target action.",
          input: z.lazy(() => {
            targetInputCompiled += 1;
            return z.object({ path: z.string(), dryRun: z.boolean().optional() });
          }),
          output: z.lazy(() => {
            targetOutputCompiled += 1;
            return z.object({ ok: z.boolean(), payload: z.string().describe("Huge output doc".repeat(50)) });
          }),
          recovery: "repeat",
          effect: "read",
          run: () => ({ ok: true, payload: "" }),
        }),
      );

      for (let i = 0; i < 380; i += 1) {
        api.action(
          action(`decoy.action_${String(i)}`, {
            description: `Decoy action ${String(i)}`,
            input: z.lazy(() => {
              decoyInputCompiled += 1;
              return z.object({ id: z.string(), n: z.number(), flag: z.boolean().optional() });
            }),
            output: z.lazy(() => {
              decoyOutputCompiled += 1;
              return z.object({
                result: z.string().describe(`Output payload ${String(i)} ${"x".repeat(200)}`),
                items: z.array(z.object({ key: z.string(), value: z.string() })),
              });
            }),
            recovery: "repeat",
            effect: "read",
            run: () => ({ result: "", items: [] }),
          }),
        );
      }

      for (let i = 0; i < 216; i += 1) {
        api.declare(
          record(
            `decoy.record_${String(i)}`,
            z.lazy(() => {
              decoyRecordCompiled += 1;
              return z.object({
                id: z.string(),
                body: z.string().describe(`Record schema ${String(i)} ${"y".repeat(200)}`),
              });
            }),
          ),
        );
      }
    }),
  );

  await host.serve();
  const owner = await connectAsOwner(home.path);
  try {
    // Targeted wire describe on a COLD host compiles ONLY target.exec.input.
    const targeted = await owner.describe({ action: "target.exec", parts: ["input"] });
    expect(targeted.actions).toHaveLength(1);
    expect(targeted.actions[0]?.name).toBe("target.exec");
    expect(targeted.actions[0]?.input).toMatchObject({ type: "object", required: ["path"] });
    expect("output" in (targeted.actions[0] ?? {})).toBe(false);
    expect(targeted.types).toEqual([]);

    expect(targetInputCompiled).toBeGreaterThan(0);
    expect(targetOutputCompiled).toBe(0);
    expect(decoyInputCompiled).toBe(0);
    expect(decoyOutputCompiled).toBe(0);
    expect(decoyRecordCompiled).toBe(0);

    // Targeted niwa.describe action also skips all decoys and target output.
    const actionTargeted = (await owner.call(DESCRIBE_ACTION, {
      action: "target.exec",
      parts: ["input"],
    })) as { actions: Array<{ name: string; input?: unknown; output?: unknown }>; digest?: string };
    expect(actionTargeted.actions).toHaveLength(1);
    expect(actionTargeted.actions[0]?.output).toBeUndefined();
    expect(targetOutputCompiled).toBe(0);
    expect(decoyInputCompiled).toBe(0);
    expect(decoyOutputCompiled).toBe(0);
    expect(decoyRecordCompiled).toBe(0);

    // Wire payload is tiny compared to full describe().
    const targetedBytes = Buffer.byteLength(JSON.stringify(targeted), "utf8");
    const full = await owner.describe();
    const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    expect(targetedBytes).toBeLessThan(2 * 1024);
    expect(fullBytes).toBeGreaterThan(200 * 1024);
    expect(targeted.digest).toBe(full.digest);
    expect(actionTargeted.digest).toBe(full.digest);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("describe digest is deterministic across hosts and changes on schema, action, plugin, or catalog mutations", async () => {
  const homeA = await tempHome();
  const homeB = await tempHome();
  const makePlugin = (extraField: boolean, summary = "Demo") =>
    plugin(
      "demo",
      (api) => {
        api.action(
          action("demo.work", {
            description: "Do demo work.",
            input: extraField
              ? z.object({ name: z.string(), count: z.number().optional() })
              : z.object({ name: z.string() }),
            output: z.object({ ok: z.boolean() }),
            recovery: "repeat",
            effect: "read",
            run: () => ({ ok: true }),
          }),
        );
      },
      { summary },
    );

  const hostA = createNiwa({ home: homeA.path });
  const hostB = createNiwa({ home: homeB.path });
  hostA.use(makePlugin(false));
  hostB.use(makePlugin(false));

  try {
    const descA = await hostA.describe();
    const descB = await hostB.describe();
    expect(descA.digest).toBe(descB.digest);
    expect(await hostA.describe()).toBe(descA);

    // Replacing the action with a different input schema (same name & description) changes digest.
    hostA.use(makePlugin(true));
    const afterSchemaChange = await hostA.describe();
    expect(afterSchemaChange.digest).not.toBe(descA.digest);

    // Changing plugin summary changes digest.
    hostA.use(makePlugin(true, "Demo updated"));
    const afterSummaryChange = await hostA.describe();
    expect(afterSummaryChange.digest).not.toBe(afterSchemaChange.digest);
  } finally {
    await hostA.close();
    await hostB.close();
    await homeA.cleanup();
    await homeB.cleanup();
  }
});

test("connectLite integrates end-to-end with real Host: calls, errors, operations, cancel, live subscribe, holder pid, and latency", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  let opRuns = 0;
  let abortedOnHost = false;

  const Guarded = record("lite.guarded", z.object({ id: z.string() }), {
    open: true,
    guard: {
      group: "lite",
      key: (d) => d.id,
      initial: () => false,
      admit: (seen) => (seen ? { code: "ALREADY_SEEN", reason: "duplicate entity" } : undefined),
      fold: () => true,
    },
  });

  host.use(
    plugin("lite-test", (api) => {
      api.declare(Guarded);
      api.action(
        action("lite.inc", {
          description: "Increment counter.",
          input: z.object({ n: z.number().int() }),
          output: z.object({ total: z.number().int(), runs: z.number().int() }),
          recovery: "repeat-with-key",
          effect: "record",
          run: ({ n }) => {
            opRuns += 1;
            return { total: n + 1, runs: opRuns };
          },
        }),
      );
      api.action(
        action("lite.fault", {
          description: "Throw structured CallError.",
          input: z.object({}),
          output: z.object({}),
          recovery: "repeat",
          effect: "read",
          run: () => {
            throw new CallError({ code: "REVISION", retryable: true, currentRev: 9, message: "revision mismatch" });
          },
        }),
      );
      api.action(
        action("lite.refuse", {
          description: "Emit guarded record.",
          input: z.object({ id: z.string() }),
          output: z.object({ ok: z.boolean() }),
          recovery: "repeat",
          effect: "record",
          run: async ({ id }, ctx) => {
            await ctx.emit(Guarded, { id });
            return { ok: true };
          },
        }),
      );
      api.action(
        action("lite.hang", {
          description: "Wait until aborted.",
          input: z.object({}),
          output: z.object({}),
          recovery: "repeat",
          effect: "read",
          run: async (_input, ctx) => {
            await new Promise<void>((resolve) => {
              ctx.signal?.addEventListener(
                "abort",
                () => {
                  abortedOnHost = true;
                  resolve();
                },
                { once: true },
              );
            });
            return {};
          },
        }),
      );
    }),
  );

  await host.serve();
  try {
    expect(livingHolderPid(home.path)).toBe(process.pid);

    const token = tokenOfLite(home.path);
    expect(token).toBeDefined();

    const lite = await connectLite({ home: home.path, id: "cli-lite-e2e", token });
    try {
      // Status call.
      const status = await lite.call<{ pid: number; home: string; seq: number }>(STATUS_ACTION, {});
      expect(status.pid).toBe(process.pid);

      // Idempotent operation retry.
      const first = await lite.call<{ total: number; runs: number }>("lite.inc", { n: 5 }, { operation: "idem-1" });
      const second = await lite.call<{ total: number; runs: number }>("lite.inc", { n: 5 }, { operation: "idem-1" });
      expect(first).toEqual({ total: 6, runs: 1 });
      expect(second).toEqual({ total: 6, runs: 1 });
      expect(opRuns).toBe(1);

      // UnknownAction error.
      await expect(lite.call("no.such.action", {})).rejects.toMatchObject({
        code: "UnknownAction",
        errorCode: "UnknownAction",
      });

      // ValidationError.
      await expect(lite.call("lite.inc", { n: "not-a-number" })).rejects.toMatchObject({
        code: "ValidationError",
        errorCode: "ValidationError",
      });

      // Structured CallError.
      try {
        await lite.call("lite.fault", {});
        expect.unreachable("expected LiteHostError");
      } catch (error) {
        expect(error).toBeInstanceOf(LiteHostError);
        const err = error as LiteHostError;
        expect(err.code).toBe("REVISION");
        expect(err.errorCode).toBe("REVISION");
        expect(err.message).toBe("revision mismatch");
        expect(err.details?.currentRev).toBe(9);
      }

      // RecordRefused.
      await lite.call("lite.refuse", { id: "e-1" });
      try {
        await lite.call("lite.refuse", { id: "e-1" });
        expect.unreachable("expected RecordRefused");
      } catch (error) {
        const err = error as LiteHostError;
        expect(err.code).toBe("ALREADY_SEEN");
        expect(err.errorCode).toBe("ALREADY_SEEN");
        expect(err.refusal?.entity).toBe("e-1");
      }

      // AbortSignal cancels host work.
      const controller = new AbortController();
      const hanging = lite.call("lite.hang", {}, { signal: controller.signal });
      await Bun.sleep(15);
      controller.abort(new Error("cancelled by test"));
      await expect(hanging).rejects.toThrow("cancelled by test");
      await Bun.sleep(20);
      expect(abortedOnHost).toBe(true);

      // Live subscribe + receive + unsubscribe.
      const received: Array<{ channel: string; data: unknown }> = [];
      const unsubscribe = await lite.subscribe("lite.chan", (frame) => received.push(frame));
      await host.live.send("lite.chan", { channel: "lite.chan", data: { step: 1 } });
      await host.live.send("lite.chan", { channel: "lite.chan", data: { step: 2 } });
      await Bun.sleep(25);
      expect(received).toEqual([
        { channel: "lite.chan", data: { step: 1 } },
        { channel: "lite.chan", data: { step: 2 } },
      ]);
      unsubscribe();
      await Bun.sleep(15);
      await host.live.send("lite.chan", { channel: "lite.chan", data: { step: 3 } });
      await Bun.sleep(20);
      expect(received).toHaveLength(2);
    } finally {
      await lite.close();
    }

    // Scoped grant denial over connectLite (call + live.subscribe).
    const limitedToken = host.issueToken(principalOf("session", "limited"), {
      grant: grant(["access.mine"]),
    });
    const limited = await connectLite({ home: home.path, id: "cli-lite-limited", token: limitedToken });
    try {
      await expect(limited.call("access.mine", {})).resolves.toBeDefined();
      try {
        await limited.call(actionName("lite.inc"), { n: 1 });
        expect.unreachable("expected denial");
      } catch (error) {
        const err = error as LiteHostError;
        expect(err.code).toBe("Denied");
        expect(err.errorCode).toBe("Denied");
        expect(err.denied?.missing).toContain("lite.inc");
      }
      await expect(limited.subscribe("lite.chan", () => undefined)).rejects.toMatchObject({
        code: "Denied",
        errorCode: "Denied",
      });
    } finally {
      await limited.close();
    }

    // Connect + status call round-trip latency against live host (< 20ms median).
    const times: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      const fast = await connectLite({ home: home.path, id: "cli-fast-ping", token });
      await fast.call(STATUS_ACTION, {});
      await fast.close();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[2]!).toBeLessThan(20);
  } finally {
    await host.close();
    expect(livingHolderPid(home.path)).toBeUndefined();
    await home.cleanup();
  }
});
