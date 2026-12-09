import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { action, actionName, record } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin, pluginName } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const coreEntry = fileURLToPath(new URL("../../core/src/index.ts", import.meta.url));
const pluginEntry = fileURLToPath(new URL("../../plugin/src/index.ts", import.meta.url));
const zodEntry = fileURLToPath(import.meta.resolve("zod"));

test("Host.describe caches repeated calls and invalidates on use, replace, unload, and dynamic catalog changes", async () => {
  const home = await tempHome();
  const host = createNiwa({ home: home.path });
  const Ping = record("cache.ping", z.object({ ok: z.boolean() }), { open: true });
  const pingAction = action("cache.ping", {
    description: "Static ping.",
    input: z.object({ text: z.string() }),
    output: z.object({ ok: z.boolean() }),
    recovery: "repeat",
    effect: "read",
    run: () => ({ ok: true }),
  });
  const dynamicOne = action("dyn.one", {
    description: "First dynamic action.",
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    recovery: "repeat",
    effect: "read",
    run: ({ n }) => ({ n }),
  });
  const dynamicTwo = action("dyn.two", {
    description: "Second dynamic action.",
    input: z.object({ name: z.string() }),
    output: z.object({ name: z.string() }),
    recovery: "repeat",
    effect: "read",
    run: ({ name }) => ({ name }),
  });

  let catalogList = [dynamicOne];
  host.use(
    plugin("static-mod", (api) => {
      api.declare(Ping);
      api.action(pingAction);
      api.catalog(() => catalogList);
    }),
  );

  try {
    await host.serve();

    // Repeated describe() calls return the exact cached Description without recomputing schemas.
    const first = await host.describe();
    const second = await host.describe();
    expect(second).toBe(first);
    expect(first.actions.some((a) => a.name === "cache.ping")).toBe(true);
    expect(first.actions.some((a) => a.name === "dyn.one")).toBe(true);
    expect(first.types.some((t) => t.name === "cache.ping")).toBe(true);

    // Dynamic catalog mutation invalidates the full cache while keeping static base action descriptions intact.
    catalogList = [dynamicOne, dynamicTwo];
    const afterCatalogAdd = await host.describe();
    expect(afterCatalogAdd).not.toBe(first);
    expect(afterCatalogAdd.actions.some((a) => a.name === "dyn.two")).toBe(true);
    expect(afterCatalogAdd.actions.find((a) => a.name === "cache.ping")).toBe(
      first.actions.find((a) => a.name === "cache.ping"),
    );
    expect(await host.describe()).toBe(afterCatalogAdd);

    // Removing from dynamic catalog invalidates again.
    catalogList = [];
    const afterCatalogRemove = await host.describe();
    expect(afterCatalogRemove.actions.some((a) => a.name === "dyn.one")).toBe(false);
    expect(afterCatalogRemove.actions.some((a) => a.name === "dyn.two")).toBe(false);
    expect(await host.describe()).toBe(afterCatalogRemove);

    // Adding a plugin invalidates cache.
    const Extra = record("extra.event", z.object({ id: z.string() }));
    const extraAction = action("extra.do", {
      description: "Extra action.",
      input: z.object({}),
      output: z.object({}),
      recovery: "repeat",
      effect: "read",
      run: () => ({}),
    });
    host.use(
      plugin("extra-mod", (api) => {
        api.declare(Extra);
        api.action(extraAction);
      }),
    );
    const afterUse = await host.describe();
    expect(afterUse).not.toBe(afterCatalogRemove);
    expect(afterUse.actions.some((a) => a.name === "extra.do")).toBe(true);
    expect(afterUse.types.some((t) => t.name === "extra.event")).toBe(true);
    expect(await host.describe()).toBe(afterUse);

    // Unloading a plugin invalidates cache.
    host.unload(pluginName("extra-mod"));
    const afterUnload = await host.describe();
    expect(afterUnload).not.toBe(afterUse);
    expect(afterUnload.actions.some((a) => a.name === "extra.do")).toBe(false);
    expect(afterUnload.types.some((t) => t.name === "extra.event")).toBe(false);
    expect(await host.describe()).toBe(afterUnload);
  } finally {
    await host.close();
    await home.cleanup();
  }
});

test("Host.describe invalidates on dynamic plugin install, upgrade, rollback, and uninstall", async () => {
  const home = await tempHome();
  const modulePath = `${home.path}/dyn-cache-plugin.ts`;
  const host = createNiwa({ home: home.path });
  await host.serve();
  const owner = await connectAsOwner(home.path);

  const writeModule = (version: string, actionSuffix: string) =>
    Bun.write(
      modulePath,
      [
        `import { z } from "${zodEntry}";`,
        `import { action } from "${coreEntry}";`,
        `import { plugin } from "${pluginEntry}";`,
        `export default plugin("dyn/cache", (api) => {`,
        `  api.action(action("dyn.${actionSuffix}", {`,
        `    description: "Version ${version}",`,
        `    input: z.object({}),`,
        `    output: z.object({ version: z.string() }),`,
        `    recovery: "repeat",`,
        `    effect: "read",`,
        `    run: () => ({ version: "${version}" }),`,
        `  }));`,
        `}, { version: "${version}" });`,
      ].join("\n"),
    );

  try {
    const before = await host.describe();
    expect(before.actions.some((a) => a.name === "dyn.v1")).toBe(false);

    await writeModule("1.0.0", "v1");
    await owner.call(actionName("plugin.install"), { plugin: "dyn/cache", module: modulePath });
    const afterV1 = await host.describe();
    expect(afterV1).not.toBe(before);
    expect(afterV1.actions.some((a) => a.name === "dyn.v1")).toBe(true);
    expect(await host.describe()).toBe(afterV1);

    await writeModule("2.0.0", "v2");
    const v2 = (await owner.call(actionName("plugin.install"), { plugin: "dyn/cache", module: modulePath })) as {
      hash: string;
    };
    const afterV2 = await host.describe();
    expect(afterV2.actions.some((a) => a.name === "dyn.v1")).toBe(false);
    expect(afterV2.actions.some((a) => a.name === "dyn.v2")).toBe(true);

    await owner.call(actionName("plugin.rollback"), { plugin: "dyn/cache", reason: "test rollback" });
    const afterRollback = await host.describe();
    expect(afterRollback.actions.some((a) => a.name === "dyn.v1")).toBe(true);
    expect(afterRollback.actions.some((a) => a.name === "dyn.v2")).toBe(false);

    const v1Hash = ((await owner.call(actionName("plugin.releases"), { plugin: "dyn/cache", detail: "full" })) as {
      releases: Array<{ status: string; hash: string }>;
    }).releases.find((r) => r.status === "active")?.hash;
    expect(v1Hash).toBeDefined();
    expect(v1Hash).not.toBe(v2.hash);

    await owner.call(actionName("plugin.uninstall"), { plugin: "dyn/cache", hash: v1Hash });
    const afterUninstall = await host.describe();
    expect(afterUninstall.actions.some((a) => a.name === "dyn.v1")).toBe(false);
    expect(await host.describe()).toBe(afterUninstall);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});
