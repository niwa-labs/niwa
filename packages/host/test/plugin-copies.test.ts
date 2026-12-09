// The copies `plugin.install` imports (`.<hash><ext>`, beside the file) keep the active release
// and its previous working release for rollback, prune older generations, and remove stale copies
// on host start and uninstall.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { actionName } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin, pluginName } from "@niwa-labs/plugin";
import { tempHome, connectAsOwner } from "@niwa-labs/testing";
import { z } from "zod";

const PLUGIN_ENTRY = fileURLToPath(new URL("../../plugin/src/index.ts", import.meta.url));
const INSTALL = actionName("plugin.install");
const UNINSTALL = actionName("plugin.uninstall");
/** A host with one plugin of its own: the actions of the host are served once a plugin is installed. */
const withBase = (home: string) => {
  const niwa = createNiwa({ home });
  niwa.use(plugin("base", () => {}));
  return niwa;
};
const Installed = z.object({ hash: z.string() });

/** Write a module that exports the plugin `swapped` at this version. */
async function write(path: string, version: string): Promise<void> {
  await Bun.write(path, `import { plugin } from "${PLUGIN_ENTRY}";\nexport default plugin("swapped", () => {}, { version: "${version}" });\n`);
}

test("upgrading preserves the previous active snapshot for rollback, prunes older generations, and removes all snapshots on uninstall", async () => {
  const home = await tempHome();
  const niwa = withBase(home.path);
  await niwa.serve();
  const owner = await connectAsOwner(home.path);
  try {
    const path = `${home.path}/swapped.ts`;
    await write(path, "1.0.0");
    const first = Installed.parse(await owner.call(INSTALL, { plugin: "swapped", module: path }));
    const copyOf = (hash: string) => `${home.path}/.${hash}.ts`;
    expect(existsSync(copyOf(first.hash))).toBe(true);

    // Reinstalling the same file hash keeps its snapshot intact.
    await owner.call(INSTALL, { plugin: "swapped", module: path });
    expect(existsSync(copyOf(first.hash))).toBe(true);

    // Upgrading to a second release keeps the previous active snapshot for rollback.
    await write(path, "2.0.0");
    const second = Installed.parse(await owner.call(INSTALL, { plugin: "swapped", module: path }));
    expect(second.hash).not.toBe(first.hash);
    expect(existsSync(copyOf(first.hash))).toBe(true);
    expect(existsSync(copyOf(second.hash))).toBe(true);
    expect(String(niwa.installed(pluginName("swapped"))?.version)).toBe("2.0.0");

    // Upgrading again prunes snapshots older than previous-good while keeping active + previous-good.
    await write(path, "3.0.0");
    const third = Installed.parse(await owner.call(INSTALL, { plugin: "swapped", module: path }));
    expect(third.hash).not.toBe(second.hash);
    expect(existsSync(copyOf(first.hash))).toBe(false);
    expect(existsSync(copyOf(second.hash))).toBe(true);
    expect(existsSync(copyOf(third.hash))).toBe(true);
    expect(String(niwa.installed(pluginName("swapped"))?.version)).toBe("3.0.0");

    // Uninstalling removes both active and previous-good snapshots.
    await owner.call(UNINSTALL, { plugin: "swapped", hash: third.hash });
    expect(existsSync(copyOf(second.hash))).toBe(false);
    expect(existsSync(copyOf(third.hash))).toBe(false);
  } finally {
    await owner.close();
    await niwa.close();
    await home.cleanup();
  }
});

test("a host start takes away the copies the installations are not made from, and nothing else", async () => {
  const home = await tempHome();
  const path = `${home.path}/swapped.ts`;
  const first = withBase(home.path);
  await first.serve();
  const owner = await connectAsOwner(home.path);
  await write(path, "v1");
  const installed = Installed.parse(await owner.call(INSTALL, { plugin: "swapped", module: path }));
  await owner.close();
  await first.close();

  // What a proposal that was never installed, or an install that was cut off, may have left.
  const stale = `${home.path}/.${"a".repeat(64)}.ts`;
  const own = `${home.path}/.${installed.hash}.ts`;
  const others = [`${home.path}/.hidden.ts`, `${home.path}/notes.txt`, `${home.path}/.${"b".repeat(63)}.ts`];
  await Bun.write(stale, "stale");
  for (const other of others) await Bun.write(other, "mine");

  const second = withBase(home.path);
  await second.serve();
  try {
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(own)).toBe(true);
    for (const other of others) expect(existsSync(other)).toBe(true);
  } finally {
    await second.close();
    await home.cleanup();
  }
});
