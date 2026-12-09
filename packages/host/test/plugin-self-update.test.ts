// Dynamic plugin self-update lifecycle: candidate -> trial -> active -> automatic rollback
// on live trial failure or host boot failure, plus manual `plugin.rollback` and `plugin.releases`.

import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { connect } from "@niwa-labs/client";
import { CORE_TYPES, actionName, grant, principalOf } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import type { PluginRelease } from "@niwa-labs/host";
import { PLUGIN_INSTALL, PLUGIN_RELEASES, PLUGIN_ROLLBACK, PLUGIN_UNINSTALL, offerKey, plugin, pluginName } from "@niwa-labs/plugin";
import { connectAsOwner, tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const CORE_ENTRY = fileURLToPath(new URL("../../core/src/index.ts", import.meta.url));
const PLUGIN_ENTRY = fileURLToPath(new URL("../../plugin/src/index.ts", import.meta.url));
const ZOD_ENTRY = Bun.resolveSync("zod", import.meta.dir);

const Installed = z.object({ plugin: z.string(), version: z.string(), hash: z.string() });
const RolledBack = z.object({
  plugin: z.string(),
  fromReleaseId: z.string(),
  toReleaseId: z.string(),
  fromVersion: z.string(),
  toVersion: z.string(),
  fromHash: z.string(),
  toHash: z.string(),
});
const ReleasesResult = z.object({ releases: z.array(z.custom<PluginRelease>()) });

function makeBaseHost(home: string) {
  const host = createNiwa({ home });
  host.use(plugin("base", () => {}));
  return host;
}

function readLog(path: string): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

/** Generate a dynamic plugin module that records service lifecycle events and exposes an action. */
function dynamicPluginSource(opts: {
  name: string;
  version: string;
  actionValue: string;
  logFile: string;
  failInSetup?: string;
  failInSetupIfFlagExists?: string;
  missingNeedAction?: string;
  failInServiceSync?: string;
  failInServiceAsync?: string;
  failInSecondService?: string;
  failInServiceIfFlagExists?: string;
}): string {
  const lines = [
    `import { appendFileSync, existsSync } from "node:fs";`,
    `import { z } from ${JSON.stringify(ZOD_ENTRY)};`,
    `import { action, actionName } from ${JSON.stringify(CORE_ENTRY)};`,
    `import { plugin } from ${JSON.stringify(PLUGIN_ENTRY)};`,
    `const log = (entry: string) => appendFileSync(${JSON.stringify(opts.logFile)}, entry + "\\n");`,
    `export default plugin(${JSON.stringify(opts.name)}, (api) => {`,
  ];
  if (opts.failInSetup !== undefined) {
    lines.push(`  throw new Error(${JSON.stringify(opts.failInSetup)});`);
  }
  if (opts.failInSetupIfFlagExists !== undefined) {
    lines.push(`  if (existsSync(${JSON.stringify(opts.failInSetupIfFlagExists)})) {`);
    lines.push(`    throw new Error("boot setup crash");`);
    lines.push(`  }`);
  }
  if (opts.missingNeedAction !== undefined) {
    lines.push(`  api.needs({ actions: [${JSON.stringify(opts.missingNeedAction)}] });`);
  }
  lines.push(
    `  api.action(action(actionName(${JSON.stringify(`${opts.name.replaceAll("/", ".")}.ping`)}), {`,
    `    description: "Returns the active release marker.",`,
    `    input: z.object({}),`,
    `    output: z.object({ value: z.string() }),`,
    `    recovery: "repeat",`,
    `    effect: "read",`,
    `    world: "niwa",`,
    `    run: () => ({ value: ${JSON.stringify(opts.actionValue)} }),`,
    `  }));`,
  );
  if (opts.failInSecondService !== undefined) {
    lines.push(
      `  api.service(() => {`,
      `    log(${JSON.stringify(`start:${opts.version}:first`)});`,
      `    return () => { log(${JSON.stringify(`stop:${opts.version}:first`)}); };`,
      `  });`,
      `  api.service(() => {`,
      `    throw new Error(${JSON.stringify(opts.failInSecondService)});`,
      `  });`,
    );
  } else if (opts.failInServiceSync !== undefined) {
    lines.push(
      `  api.service(() => {`,
      `    throw new Error(${JSON.stringify(opts.failInServiceSync)});`,
      `  });`,
    );
  } else if (opts.failInServiceAsync !== undefined) {
    lines.push(
      `  api.service(async () => {`,
      `    await Promise.resolve();`,
      `    throw new Error(${JSON.stringify(opts.failInServiceAsync)});`,
      `  });`,
    );
  } else if (opts.failInServiceIfFlagExists !== undefined) {
    lines.push(
      `  api.service(() => {`,
      `    if (existsSync(${JSON.stringify(opts.failInServiceIfFlagExists)})) {`,
      `      throw new Error("boot service crash");`,
      `    }`,
      `    log(${JSON.stringify(`start:${opts.version}`)});`,
      `    return () => { log(${JSON.stringify(`stop:${opts.version}`)}); };`,
      `  });`,
    );
  } else {
    lines.push(
      `  api.service(() => {`,
      `    log(${JSON.stringify(`start:${opts.version}`)});`,
      `    return () => { log(${JSON.stringify(`stop:${opts.version}`)}); };`,
      `  });`,
    );
  }
  lines.push(`}, { version: ${JSON.stringify(opts.version)} });`, "");
  return lines.join("\n");
}

test("live upgrade failure in setup() or missing provider keeps prior release active and untouched", async () => {
  const home = await tempHome();
  const host = makeBaseHost(home.path);
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "alpha", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual(["start:1.0.0"]);

    // Broken candidate throwing in setup(): prior release stays active without service disruption.
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.0.0",
        actionValue: "beta",
        logFile,
        failInSetup: "setup exploded",
      }),
    );
    await expect(owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath })).rejects.toThrow("setup exploded");
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual(["start:1.0.0"]);

    // Broken candidate with missing provider (`api.needs`): prior release stays active.
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "3.0.0",
        actionValue: "gamma",
        logFile,
        missingNeedAction: "nonexistent.action",
      }),
    );
    await expect(owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath })).rejects.toThrow("nonexistent.action");
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual(["start:1.0.0"]);

    // Only the successful initial install emitted `niwa.plugin.installed`.
    const installedRecords = await host.records.read({ types: [CORE_TYPES.pluginInstalled] });
    expect(installedRecords).toHaveLength(1);
    expect((installedRecords[0]?.data as { hash: string }).hash).toBe(first.hash);

    const failedRecords = await host.records.read({ types: [CORE_TYPES.pluginTrialFailed] });
    expect(failedRecords).toHaveLength(2);

    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/worker", detail: "full" }));
    expect(releases.map((r) => [r.version, r.status])).toEqual([
      ["3.0.0", "failed"],
      ["2.0.0", "failed"],
      ["1.0.0", "active"],
    ]);
    // Broken candidates' snapshots were cleaned up while active release snapshot remains.
    expect(existsSync(join(home.path, `.${first.hash}.ts`))).toBe(true);
    expect(existsSync(releases[0]!.snapshotPath)).toBe(false);
    expect(existsSync(releases[1]!.snapshotPath)).toBe(false);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("live upgrade failure in service.start() stops partial services and auto-rolls back to prior active release", async () => {
  const home = await tempHome();
  const host = makeBaseHost(home.path);
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "alpha", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual(["start:1.0.0"]);

    // Multi-service candidate: service #1 starts, service #2 throws -> service #1 stopped, 1.0.0 restored & restarted.
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.0.0",
        actionValue: "beta",
        logFile,
        failInSecondService: "second service failed",
      }),
    );
    await expect(owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath })).rejects.toThrow(
      /rolled back to "1\.0\.0"/,
    );
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual([
      "start:1.0.0",
      "stop:1.0.0",
      "start:2.0.0:first",
      "stop:2.0.0:first",
      "start:1.0.0",
    ]);

    // Async service startup rejection also auto-rolls back to 1.0.0.
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.1.0",
        actionValue: "beta-async",
        logFile,
        failInServiceAsync: "async startup rejected",
      }),
    );
    await expect(owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath })).rejects.toThrow(
      /rolled back to "1\.0\.0"/,
    );
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "alpha" });
    expect(readLog(logFile)).toEqual([
      "start:1.0.0",
      "stop:1.0.0",
      "start:2.0.0:first",
      "stop:2.0.0:first",
      "start:1.0.0",
      "stop:1.0.0",
      "start:1.0.0",
    ]);

    const installedRecords = await host.records.read({ types: [CORE_TYPES.pluginInstalled] });
    expect(installedRecords).toHaveLength(1);
    expect((installedRecords[0]?.data as { hash: string }).hash).toBe(first.hash);

    const rolledBackRecords = await host.records.read({ types: [CORE_TYPES.pluginRolledBack] });
    expect(rolledBackRecords).toHaveLength(2);
    expect(rolledBackRecords[0]?.data).toMatchObject({
      plugin: "rin/worker",
      failedVersion: "2.0.0",
      restoredVersion: "1.0.0",
      phase: "install",
    });

    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/worker" }));
    expect(releases.map((r) => [r.version, r.status])).toEqual([
      ["2.1.0", "rolled-back"],
      ["2.0.0", "rolled-back"],
      ["1.0.0", "active"],
    ]);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("fresh live install that fails in service.start() aborts cleanly without leaving the plugin loaded", async () => {
  const home = await tempHome();
  const host = makeBaseHost(home.path);
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "fresh-broken.ts");
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/fresh",
        version: "1.0.0",
        actionValue: "never",
        logFile,
        failInServiceSync: "fresh service crash",
      }),
    );
    await expect(owner.call(PLUGIN_INSTALL, { plugin: "rin/fresh", module: modPath })).rejects.toThrow(
      /install aborted/,
    );
    expect(host.installed(pluginName("rin/fresh"))).toBeUndefined();
    expect(await host.records.read({ types: [CORE_TYPES.pluginInstalled] })).toHaveLength(0);
    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/fresh", detail: "full" }));
    expect(releases).toHaveLength(1);
    expect(releases[0]?.status).toBe("failed");
    expect(releases[0]?.error).toContain("fresh service crash");
    expect(existsSync(releases[0]!.snapshotPath)).toBe(false);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("host restart auto-rolls back a dynamic plugin whose upgraded service crashes on boot", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  const crashFlag = join(home.path, "crash-on-boot.flag");

  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "stable", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));

    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.0.0",
        actionValue: "fragile",
        logFile,
        failInServiceIfFlagExists: crashFlag,
      }),
    );
    const second = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "fragile" });

    // Remove the mutable source file completely: rollback must rely on the preserved snapshot.
    rmSync(modPath, { force: true });
    expect(existsSync(join(home.path, `.${first.hash}.ts`))).toBe(true);
    expect(existsSync(join(home.path, `.${second.hash}.ts`))).toBe(true);

    await owner.close();
    await host.close();

    // Flip the crash flag so 2.0.0 fails on the next host boot.
    writeFileSync(crashFlag, "crash");

    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);

    // Host booted cleanly with 1.0.0 restored and its service running.
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "stable" });
    expect(readLog(logFile).at(-1)).toBe("start:1.0.0");

    const rolledBackRecords = await host.records.read({ types: [CORE_TYPES.pluginRolledBack] });
    expect(rolledBackRecords).toHaveLength(1);
    expect(rolledBackRecords[0]?.data).toMatchObject({
      plugin: "rin/worker",
      failedVersion: "2.0.0",
      restoredVersion: "1.0.0",
      failedHash: second.hash,
      restoredHash: first.hash,
      phase: "boot",
    });

    // Journal-only readers (e.g. rin.self.history) see the restored release as latest installed.
    const installedRecords = await host.records.read({ types: [CORE_TYPES.pluginInstalled] });
    expect(installedRecords.at(-1)?.data).toMatchObject({
      plugin: "rin/worker",
      version: "1.0.0",
      hash: first.hash,
    });

    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/worker" }));
    expect(releases.map((r) => [r.version, r.status])).toEqual([
      ["2.0.0", "rolled-back"],
      ["1.0.0", "active"],
    ]);
  } finally {
    await owner.close().catch(() => {});
    await host.close();
    await home.cleanup();
  }
});

test("host restart auto-rolls back a dynamic plugin whose upgraded setup() fails or snapshot is corrupted on boot", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  const crashFlag = join(home.path, "setup-crash.flag");

  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "stable", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));

    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.0.0",
        actionValue: "fragile-setup",
        logFile,
        failInSetupIfFlagExists: crashFlag,
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath });
    await owner.close();
    await host.close();

    writeFileSync(crashFlag, "crash");
    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);

    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "stable" });

    // Upgrade again to 3.0.0, then corrupt 3.0.0's snapshot on disk before restarting.
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "3.0.0", actionValue: "tampered", logFile }),
    );
    const third = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));
    await owner.close();
    await host.close();

    writeFileSync(join(home.path, `.${third.hash}.ts`), "corrupted bytes");

    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);

    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "stable" });
    expect(existsSync(join(home.path, `.${first.hash}.ts`))).toBe(true);
    expect(await host.records.read({ types: [CORE_TYPES.pluginRolledBack] })).toHaveLength(2);
  } finally {
    await owner.close().catch(() => {});
    await host.close();
    await home.cleanup();
  }
});

test("fresh dynamic plugin broken on next host restart is disabled without bricking host boot", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "solo.ts");
  const crashFlag = join(home.path, "solo-crash.flag");

  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/solo",
        version: "1.0.0",
        actionValue: "solo-ok",
        logFile,
        failInServiceIfFlagExists: crashFlag,
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/solo", module: modPath });
    expect(await owner.call(actionName("rin.solo.ping"), {})).toEqual({ value: "solo-ok" });

    await owner.close();
    await host.close();

    writeFileSync(crashFlag, "crash");
    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);

    // Core host and configured plugin booted cleanly; broken fresh dynamic plugin is disabled.
    expect(host.installed(pluginName("base"))).toBeDefined();
    expect(host.installed(pluginName("rin/solo"))).toBeUndefined();

    const failedRecords = await host.records.read({ types: [CORE_TYPES.pluginTrialFailed] });
    expect(failedRecords).toHaveLength(1);
    expect(failedRecords[0]?.data).toMatchObject({
      plugin: "rin/solo",
      version: "1.0.0",
      phase: "boot",
      stage: "service",
      disabled: true,
    });

    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/solo", detail: "full" }));
    expect(releases).toHaveLength(1);
    expect(releases[0]?.status).toBe("failed");
    expect(releases[0]?.error).toContain("boot service crash");
  } finally {
    await owner.close().catch(() => {});
    await host.close();
    await home.cleanup();
  }
});

test("interrupted trial release on host restart rolls back when broken and promotes when healthy", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  const crashFlag = join(home.path, "trial-crash.flag");

  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "stable", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));

    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/worker",
        version: "2.0.0",
        actionValue: "trial-build",
        logFile,
        failInServiceIfFlagExists: crashFlag,
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath });

    // Simulate a crash that left 2.0.0 in `trial` while 1.0.0 remained `active`.
    host.db.sqlite.run("UPDATE plugin_releases SET status = 'trial' WHERE plugin = 'rin/worker' AND version = '2.0.0'");
    host.db.sqlite.run("UPDATE plugin_releases SET status = 'active' WHERE plugin = 'rin/worker' AND version = '1.0.0'");
    await owner.close();
    await host.close();

    // Case 1: interrupted trial is broken -> rolls back to 1.0.0.
    writeFileSync(crashFlag, "crash");
    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "stable" });

    // Case 2: interrupted trial is healthy -> promotes to active on boot.
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "3.0.0", actionValue: "healthy-trial", logFile }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath });
    host.db.sqlite.run("UPDATE plugin_releases SET status = 'trial' WHERE plugin = 'rin/worker' AND version = '3.0.0'");
    host.db.sqlite.run("UPDATE plugin_releases SET status = 'active' WHERE plugin = 'rin/worker' AND version = '1.0.0'");
    await owner.close();
    await host.close();

    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("3.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "healthy-trial" });
    const { releases } = ReleasesResult.parse(await owner.call(PLUGIN_RELEASES, { plugin: "rin/worker" }));
    expect(releases.find((r) => r.version === "3.0.0")?.status).toBe("active");
    expect(releases.find((r) => r.version === "1.0.0")?.status).toBe("superseded");
    expect(existsSync(join(home.path, `.${first.hash}.ts`))).toBe(true);
  } finally {
    await owner.close().catch(() => {});
    await host.close();
    await home.cleanup();
  }
});

test("manual plugin.rollback restores the previous snapshot cleanly and enforces owner-only access", async () => {
  const home = await tempHome();
  const host = makeBaseHost(home.path);
  await host.serve();
  const owner = await connectAsOwner(home.path);
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "worker.ts");
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "1.0.0", actionValue: "first-good", logFile }),
    );
    const first = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));

    // Cannot roll back when there is no previous release.
    await expect(owner.call(PLUGIN_ROLLBACK, { plugin: "rin/worker" })).rejects.toThrow("no previous release");

    await Bun.write(
      modPath,
      dynamicPluginSource({ name: "rin/worker", version: "2.0.0", actionValue: "second-good", logFile }),
    );
    const second = Installed.parse(await owner.call(PLUGIN_INSTALL, { plugin: "rin/worker", module: modPath }));
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "second-good" });

    // Delete the mutable source file so rollback must use the immutable snapshot.
    rmSync(modPath, { force: true });

    // Non-owner session cannot call plugin.rollback or plugin.releases even with a matching grant.
    const token = host.issueToken(principalOf("session", "non-owner"), {
      grant: grant(["plugin.rollback@rin/*", "plugin.releases"]),
    });
    const session = await connect({ home: home.path, id: "non-owner", token });
    try {
      await expect(session.call(PLUGIN_ROLLBACK, { plugin: "rin/worker" })).rejects.toThrow("only the owner");
      await expect(session.call(PLUGIN_RELEASES, { plugin: "rin/worker" })).rejects.toThrow("only the owner");
    } finally {
      await session.close();
    }

    // Owner triggers manual rollback.
    const rolled = RolledBack.parse(
      await owner.call(PLUGIN_ROLLBACK, { plugin: "rin/worker", reason: "regression spotted" }),
    );
    expect(rolled).toMatchObject({
      plugin: "rin/worker",
      fromVersion: "2.0.0",
      toVersion: "1.0.0",
      fromHash: second.hash,
      toHash: first.hash,
    });
    expect(String(host.installed(pluginName("rin/worker"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.worker.ping"), {})).toEqual({ value: "first-good" });
    expect(readLog(logFile)).toEqual([
      "start:1.0.0",
      "stop:1.0.0",
      "start:2.0.0",
      "stop:2.0.0",
      "start:1.0.0",
    ]);

    const rolledBackRecords = await host.records.read({ types: [CORE_TYPES.pluginRolledBack] });
    expect(rolledBackRecords).toHaveLength(1);
    expect(rolledBackRecords[0]?.data).toMatchObject({
      plugin: "rin/worker",
      phase: "manual",
      reason: "regression spotted",
    });

    // Journal-only readers also see the restored release as the latest `niwa.plugin.installed`.
    const installedRecords = await host.records.read({ types: [CORE_TYPES.pluginInstalled] });
    expect(installedRecords.at(-1)?.data).toMatchObject({
      plugin: "rin/worker",
      version: "1.0.0",
      hash: first.hash,
    });

    // Uninstalling after rollback works against the restored active hash (first.hash).
    await expect(owner.call(PLUGIN_UNINSTALL, { plugin: "rin/worker", hash: second.hash })).rejects.toThrow(
      "selected hash",
    );
    await owner.call(PLUGIN_UNINSTALL, { plugin: "rin/worker", hash: first.hash });
    expect(host.installed(pluginName("rin/worker"))).toBeUndefined();
    expect(existsSync(join(home.path, `.${first.hash}.ts`))).toBe(false);
    expect(existsSync(join(home.path, `.${second.hash}.ts`))).toBe(false);
  } finally {
    await owner.close();
    await host.close();
    await home.cleanup();
  }
});

test("host restart rolls back a dynamic consumer whose provider plugin fails on boot", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const providerPath = join(home.path, "provider.ts");
  const consumerPath = join(home.path, "consumer.ts");
  const crashFlag = join(home.path, "provider-crash.flag");

  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    // Consumer 1.0.0 works standalone; provider 1.0.0 will crash on next boot.
    await Bun.write(
      consumerPath,
      dynamicPluginSource({ name: "rin/consumer", version: "1.0.0", actionValue: "standalone", logFile }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/consumer", module: consumerPath });

    await Bun.write(
      providerPath,
      dynamicPluginSource({
        name: "rin/provider",
        version: "1.0.0",
        actionValue: "provided",
        logFile,
        failInServiceIfFlagExists: crashFlag,
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/provider", module: providerPath });

    // Upgrade consumer to 2.0.0 requiring provider's action.
    await Bun.write(
      consumerPath,
      dynamicPluginSource({
        name: "rin/consumer",
        version: "2.0.0",
        actionValue: "coupled",
        logFile,
        missingNeedAction: "rin.provider.ping",
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/consumer", module: consumerPath });
    expect(await owner.call(actionName("rin.consumer.ping"), {})).toEqual({ value: "coupled" });

    await owner.close();
    await host.close();

    // Provider fails on boot -> disabled; consumer 2.0.0 loses its provider -> auto-rolls back to 1.0.0!
    writeFileSync(crashFlag, "crash");
    host = makeBaseHost(home.path);
    await host.serve();
    owner = await connectAsOwner(home.path);

    expect(host.installed(pluginName("rin/provider"))).toBeUndefined();
    expect(String(host.installed(pluginName("rin/consumer"))?.version)).toBe("1.0.0");
    expect(await owner.call(actionName("rin.consumer.ping"), {})).toEqual({ value: "standalone" });
  } finally {
    await owner.close().catch(() => {});
    await host.close();
    await home.cleanup();
  }
});

test("configured plugin needing a disabled dynamic plugin logs a diagnostic and does not brick boot", async () => {
  const home = await tempHome();
  const logFile = join(home.path, "service.log");
  const modPath = join(home.path, "dynamic-provider.ts");
  const crashFlag = join(home.path, "dynamic-provider-crash.flag");

  // First boot installs dynamic plugin `rin/ext` cleanly (with no prior release).
  let host = makeBaseHost(home.path);
  await host.serve();
  let owner = await connectAsOwner(home.path);
  try {
    await Bun.write(
      modPath,
      dynamicPluginSource({
        name: "rin/ext",
        version: "1.0.0",
        actionValue: "ext-ok",
        logFile,
        failInServiceIfFlagExists: crashFlag,
      }),
    );
    await owner.call(PLUGIN_INSTALL, { plugin: "rin/ext", module: modPath });
    await owner.close();
    await host.close();

    // Now dynamic `rin/ext` breaks on restart while configured plugins `cfg-need` and `cfg-offer` depend on it.
    writeFileSync(crashFlag, "crash");
    const extPoint = offerKey<string>("ext.hook", "rin/ext");
    host = createNiwa({ home: home.path });
    host.use(
      plugin("base", () => {}),
      plugin("cfg-need", (api) => {
        api.needs({ actions: ["rin.ext.ping"] });
      }),
      plugin("cfg-offer", (api) => {
        api.offer(extPoint, "hello");
      }),
    );
    await host.serve();
    owner = await connectAsOwner(home.path);

    // Host booted cleanly despite `rin/ext` being disabled with no previous release.
    expect(host.installed(pluginName("base"))).toBeDefined();
    expect(host.installed(pluginName("cfg-need"))).toBeDefined();
    expect(host.installed(pluginName("cfg-offer"))).toBeDefined();
    expect(host.installed(pluginName("rin/ext"))).toBeUndefined();

    const failedRecords = await host.records.read({ types: [CORE_TYPES.pluginTrialFailed] });
    const providerDiags = failedRecords.filter(
      (r) => (r.data as { stage?: string }).stage === "providers",
    );
    expect(providerDiags.map((r) => r.data)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          plugin: "cfg-need",
          phase: "boot",
          stage: "providers",
          missingKey: "rin.ext.ping",
          disabledPlugin: "rin/ext",
          disabled: false,
        }),
        expect.objectContaining({
          plugin: "cfg-offer",
          phase: "boot",
          stage: "providers",
          missingKey: "ext.hook",
          disabledPlugin: "rin/ext",
          disabled: false,
        }),
      ]),
    );
    await owner.close();
    await host.close();

    // Genuine static-composition error (unrelated missing action) still refuses to serve!
    const badHost = createNiwa({ home: home.path });
    badHost.use(
      plugin("base", () => {}),
      plugin("cfg-broken", (api) => {
        api.needs({ actions: ["totally.nonexistent.action"] });
      }),
    );
    await expect(badHost.serve()).rejects.toThrow("totally.nonexistent.action");
    await badHost.close();
  } finally {
    await owner.close().catch(() => {});
    await host.close().catch(() => {});
    await home.cleanup();
  }
});
