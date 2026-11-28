import { join } from "node:path";

import { expect, test } from "bun:test";
import { connectAsOwner, eventually, live, spawnHost, tempHome, watch } from "@niwa-labs/testing";

test.skipIf(!live)("a Claude Code question survives a host restart without another prompt", async () => {
  const home = await tempHome();
  const hosts: Array<ReturnType<typeof spawnHost>> = [];
  let watcher: Awaited<ReturnType<typeof watch>> | undefined;
  try {
    const hostFile = join(import.meta.dir, "fixtures/ask-receipt/live-host.ts");
    const first = spawnHost(hostFile, home.path);
    hosts.push(first);
    await first.ready();
    watcher = await watch(home.path);
    const owner = await connectAsOwner(home.path);
    const { run } = await owner.call("workflow.start" as never, {
      file: join(import.meta.dir, "fixtures/ask-receipt/live-script.js"),
    } as never) as { run: string };
    await eventually(
      () => watcher!.seen.some((record) =>
        record.type === "niwa.step.intent" && (record.data as { action?: string }).action === "session.ask"),
      30_000,
      "the question should be asked",
    );
    // The live question runs a command for eight seconds. Let it reach Claude before the kill.
    await Bun.sleep(3_000);
    await first.kill();
    await owner.close().catch(() => {});
    await Bun.sleep(16_000);

    const second = spawnHost(hostFile, home.path);
    hosts.push(second);
    await second.ready();
    await eventually(
      () => watcher!.seen.some((record) =>
        record.type === "workflow.run.finished" && (record.data as { run?: string }).run === run),
      30_000,
      "the workflow should finish from the native transcript",
    );
    const finished = watcher.seen.find((record) =>
      record.type === "workflow.run.finished" && (record.data as { run?: string }).run === run);
    expect(finished?.data).toMatchObject({ outcome: { status: "done", result: { answer: expect.any(String) } } });
    expect(watcher.seen.filter((record) =>
      record.type === "niwa.step.intent" && (record.data as { action?: string }).action === "session.ask")).toHaveLength(1);
  } finally {
    await watcher?.stop();
    for (const host of hosts) await host.kill().catch(() => {});
    await home.cleanup();
  }
}, 100_000);
