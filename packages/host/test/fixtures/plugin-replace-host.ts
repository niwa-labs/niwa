// Host fixture for replacing and unloading a plugin while a handler is in flight.

import { action, record } from "@niwa-labs/core";
import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import type { Host } from "@niwa-labs/host";
import type { Plugin } from "@niwa-labs/plugin";
import { counter, gate, stubAction } from "@niwa-labs/testing";
import { z } from "zod";

export const Start = record("plugin-replace.start", z.object({ n: z.number() }), { open: true });
export const Finished = record("plugin-replace.finished", z.object({ by: z.string(), n: z.number() }), { open: true });

const NoInput = z.object({});
const Ok = z.object({ ok: z.boolean() });

let host: Host | undefined;
let pV1: Plugin | undefined;
let pV2: Plugin | undefined;

export const upgrade = action("fixture.upgrade", {
  description: "Replace plugin p with its changed version.",
  input: NoInput,
  output: Ok,
  recovery: "repeat",
  effect: "write",
  run: async () => {
    if (host === undefined || pV2 === undefined) {
      throw new Error("fixture.upgrade: the host is not running");
    }
    host.use(pV2);
    return { ok: true };
  },
});

export const unload = action("fixture.unload", {
  description: "Unload plugin p.",
  input: NoInput,
  output: Ok,
  recovery: "repeat",
  effect: "write",
  run: async () => {
    if (host === undefined || pV1 === undefined) {
      throw new Error("fixture.unload: the host is not running");
    }
    host.unload(pV1.name);
    return { ok: true };
  },
});

const control = plugin("fixture-control", (api) => {
  api.declare(Start, Finished);
  api.action(upgrade);
  api.action(unload);
});

function buildPlugins(home: string): { v1: Plugin; v2: Plugin } {
  const v1Finish = stubAction("v1-finish", {
    home,
    input: z.object({ n: z.number() }),
    output: Ok,
    recovery: "repeat",
    effect: "write",
    result: () => ({ ok: true }),
  });

  const v2Run = stubAction("v2-run", {
    home,
    input: z.object({ n: z.number() }),
    output: Ok,
    recovery: "repeat",
    effect: "write",
    result: () => ({ ok: true }),
  });

  const v1 = plugin("p", (api) => {
    api.action(v1Finish);
    api.on(Start, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      counter(home, "v1-entered").hit();
      await gate(home, "v1-gate").wait();
      await ctx.call(v1Finish, { n: data.n });
      await ctx.emit(Finished, { by: "v1", n: data.n });
    });
  }, { version: "1" });

  const v2 = plugin("p", (api) => {
    api.action(v1Finish);
    api.action(v2Run);
    api.on(Start, { concurrency: Number.POSITIVE_INFINITY }, async (data, ctx) => {
      await ctx.call(v2Run, { n: data.n });
      await ctx.emit(Finished, { by: "v2", n: data.n });
    });
  }, { version: "2" });

  return { v1, v2 };
}

if (import.meta.main) {
  const home = process.argv[2];
  if (!home) {
    console.error("usage: bun plugin-replace-host.ts <home>");
    process.exit(2);
  }
  const niwa = createNiwa({ home });
  host = niwa;
  const plugins = buildPlugins(home);
  pV1 = plugins.v1;
  pV2 = plugins.v2;
  niwa.use(control);
  niwa.use(pV1);
  await niwa.serve();
  process.on("SIGTERM", () => {
    void niwa.close().then(() => process.exit(0));
  });
}
