// The rules of the host that no scenario check covers directly: who may write what, who a client
// is, and that a concurrent handler running a slow job holds nobody back.

import { expect, test } from "bun:test";

import { action, principalOf, record, UnknownType } from "@niwa-labs/core";
import { connect } from "@niwa-labs/client";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { Caller, StoredRecord } from "@niwa-labs/core";
import type { Host } from "@niwa-labs/host";
import { tempHome } from "@niwa-labs/testing";
import { z } from "zod";

const Job = record("host.job", z.object({ n: z.number(), wait: z.boolean() }));
const Seen = record("host.seen", z.object({ n: z.number() }));

const whoami = action("host.whoami", {
  description: "Returns the caller the host bound to this call.",
  input: z.object({}),
  output: z.object({ caller: z.string() }),
  recovery: "repeat",
  effect: "write",
  run: async (_input, ctx) => ({ caller: callerName(ctx.caller) }),
});

function callerName(caller: Caller): string {
  return caller.kind === "client" ? caller.id : caller.kind;
}

async function withHost(
  run: (host: Host, home: string, releaseGate: () => void) => Promise<void>,
): Promise<void> {
  const home = await tempHome();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const jobs = plugin("host-rules", (api) => {
    api.declare(Job, Seen);
    api.action(whoami);
    api.on(Job, { concurrency: Number.POSITIVE_INFINITY }, async (job, ctx) => {
      if (job.wait) await gate;
      await ctx.emit(Seen, { n: job.n });
    });
  });
  const host = createNiwa({ home: home.path });
  host.use(jobs);
  await host.serve();
  try {
    await run(host, home.path, release);
  } finally {
    release();
    await host.close();
    await home.cleanup();
  }
}

async function collect(host: Host, kind: string, count: number): Promise<StoredRecord[]> {
  const found: StoredRecord[] = [];
  for await (const rec of host.records.since()) {
    if (rec.type === kind) found.push(rec);
    if (found.length === count) break;
  }
  return found;
}

test("the host refuses to write a type of the core: only the core writes those", async () => {
  await withHost(async (host) => {
    const forged = record("niwa.handler.failed", z.unknown());
    await expect(host.emit(forged, { handler: "x", error: "boom" })).rejects.toBeInstanceOf(
      UnknownType,
    );
  });
});

test("a client is named by the host: two clients with one label are two callers", async () => {
  await withHost(async (host, home) => {
    const plain = host.issueToken(principalOf("client", "same"));
    const a = await connect({ home, id: "same", token: plain });
    const b = await connect({ home, id: "same", token: plain });
    const first = await a.call(whoami, {});
    const second = await b.call(whoami, {});
    expect(first.caller).toStartWith("same#");
    expect(second.caller).toStartWith("same#");
    expect(second.caller).not.toBe(first.caller);
    await a.close();
    await b.close();
  });
});

test("a slow concurrent handler holds nobody back, and finishes when unblocked", async () => {
  await withHost(async (host, _home, releaseGate) => {
    await host.emit(Job, { n: 1, wait: true });
    await host.emit(Job, { n: 2, wait: false });
    const early = await collect(host, "host.seen", 1);
    expect(early.map((rec) => rec.data)).toEqual([{ n: 2 }]);
    releaseGate();
    const all = await collect(host, "host.seen", 2);
    expect(all.map((rec) => rec.data)).toEqual([{ n: 2 }, { n: 1 }]);
  });
});
