// Catching up: records written before a handler is installed are handled once in order when
// the handler starts with `from: "start"`, and restarting handles nothing a second time.

import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { StoredRecord } from "@niwa-labs/core";
import { counter, eventually, tempHome, connectAsOwner } from "@niwa-labs/testing";
import { z } from "zod";

import { Handled, Item } from "./fixtures/catch-up-host.ts";

const HOST_SCRIPT = fileURLToPath(new URL("./fixtures/catch-up-host.ts", import.meta.url));

const NumberData = z.object({ n: z.number() });

function numbersOf(records: StoredRecord[], type: string): number[] {
  const numbers: number[] = [];
  for (const record of records) {
    if (record.type !== type) continue;
    const parsed = NumberData.safeParse(record.data);
    if (parsed.success) numbers.push(parsed.data.n);
  }
  return numbers;
}

interface VariantHost {
  ready(): Promise<void>;
  stop(): Promise<void>;
}

function spawnVariant(home: string, variant: "nohandler" | "handler"): VariantHost {
  const proc = Bun.spawn([process.execPath, resolve(HOST_SCRIPT), home, variant], {
    stdout: "pipe",
    stderr: "pipe",
  });
  let readyError: Error | undefined;
  let stopped = false;

  const stderr = new Response(proc.stderr).text();
  const exit = proc.exited.then(async (code) => {
    if (stopped) return;
    const err = await stderr;
    readyError = new Error(`host (${variant}) exited with code ${code}: ${err}`);
  });

  return {
    async ready() {
      const deadline = Date.now() + 15_000;
      for (;;) {
        if (readyError !== undefined) throw readyError;
        try {
          const client = await connectAsOwner(home, "ready-probe");
          await client.close();
          return;
        } catch {
          if (Date.now() >= deadline) {
            throw new Error(`host (${variant}) did not become ready within 15s`);
          }
          await Bun.sleep(50);
        }
      }
    },
    async stop() {
      stopped = true;
      proc.kill("SIGTERM");
      await Promise.race([exit, Bun.sleep(5_000)]);
    },
  };
}

test("catching up: the items are handled exactly once and in order, and a restart handles nothing twice", async () => {
  const home = await tempHome();
  const homePath = home.path;
  const clients: Array<{ close(): Promise<void> }> = [];
  const hosts: VariantHost[] = [];

  try {
    // 1. A host without the handler receives items and leaves them unhandled.
    const writer = spawnVariant(homePath, "nohandler");
    hosts.push(writer);
    await writer.ready();

    const client = await connectAsOwner(homePath);
    clients.push(client);

    for (const n of [1, 2, 3, 4, 5]) {
      await client.emit(Item, { n });
    }
    expect(counter(homePath, "seen").count()).toBe(0);
    const before = await client.records.read();
    expect(numbersOf(before, Item.name)).toEqual([1, 2, 3, 4, 5]);
    expect(numbersOf(before, Handled.name)).toEqual([]);

    await writer.stop();
    await client.close().catch(() => {});

    // 2. The host with the handler catches up from the start of the journal in seq order.
    const catcher = spawnVariant(homePath, "handler");
    hosts.push(catcher);
    await catcher.ready();

    const observer = await connectAsOwner(homePath);
    clients.push(observer);

    await eventually(
      async () => numbersOf(await observer.records.read(), Handled.name).length === 5,
      15_000,
      "the five items should have been handled by the host with the handler",
    );
    expect(counter(homePath, "seen").count()).toBe(5);
    expect(numbersOf(await observer.records.read(), Handled.name)).toEqual([1, 2, 3, 4, 5]);

    await catcher.stop();
    await observer.close().catch(() => {});

    // 3. Restarting with the persisted cursor handles nothing a second time.
    const restarted = spawnVariant(homePath, "handler");
    hosts.push(restarted);
    await restarted.ready();

    await Bun.sleep(500);
    expect(counter(homePath, "seen").count()).toBe(5);

    const afterRestart = await connectAsOwner(homePath);
    clients.push(afterRestart);
    expect(numbersOf(await afterRestart.records.read(), Handled.name)).toEqual([1, 2, 3, 4, 5]);
    await afterRestart.close().catch(() => {});
  } finally {
    for (const client of clients) {
      await client.close().catch(() => {});
    }
    for (const host of hosts) {
      await host.stop().catch(() => {});
    }
    await home.cleanup();
  }
}, 60_000);
