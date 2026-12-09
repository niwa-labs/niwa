// Replacing a plugin: an in-flight handler finishes on the old code, new records run on the new
// code, and after unload no handler runs while every record stays readable.

import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { connect } from "@niwa-labs/client";
import { counter, eventually, gate, spawnHost, tempHome, connectAsOwner } from "@niwa-labs/testing";

import { Finished, Start, unload, upgrade } from "./fixtures/plugin-replace-host.ts";

const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/plugin-replace-host.ts", import.meta.url));

test("replacing a plugin: in-flight handler finishes on old code, new records run on new code, and unload keeps records readable", async () => {
  const home = await tempHome();
  const homePath = home.path;
  let host: ReturnType<typeof spawnHost> | undefined;
  let client: Awaited<ReturnType<typeof connect>> | undefined;

  try {
    host = spawnHost(HOST_SCRIPT, homePath);
    await host.ready();
    client = await connectAsOwner(homePath);

    await client.emit(Start, { n: 1 });
    await eventually(() => counter(homePath, "v1-entered").count() === 1, 10_000, "v1 should enter");
    expect(counter(homePath, "v1-finish").count()).toBe(0);
    expect(counter(homePath, "v2-run").count()).toBe(0);

    // Replace plugin "p" with v2 while v1 is still in flight.
    expect((await client.call(upgrade, {})).ok).toBe(true);

    // Unblock v1: it finishes on the old code.
    gate(homePath, "v1-gate").open();
    await eventually(() => counter(homePath, "v1-finish").count() === 1, 10_000, "v1 should finish");
    expect(counter(homePath, "v2-run").count()).toBe(0);

    // New record is handled by v2.
    await client.emit(Start, { n: 2 });
    await eventually(() => counter(homePath, "v2-run").count() === 1, 10_000, "v2 should handle new record");

    // Unload plugin "p": no handler runs for new records, and prior records remain readable.
    expect((await client.call(unload, {})).ok).toBe(true);
    await client.emit(Start, { n: 3 });
    await Bun.sleep(300);
    expect(counter(homePath, "v2-run").count()).toBe(1);

    const finished = await client.records.read({ types: [Finished] });
    expect(finished.map((r) => r.data)).toEqual([
      { by: "v1", n: 1 },
      { by: "v2", n: 2 },
    ]);
  } finally {
    gate(homePath, "v1-gate").open();
    await client?.close().catch(() => {});
    await host?.stop().catch(() => {});
    await home.cleanup();
  }
}, 45_000);
