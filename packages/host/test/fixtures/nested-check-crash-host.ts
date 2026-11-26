// The host program for the scenario "a call cut off while a call inside it was working".
//
// The plugin declares the record Start { n }. Its handler has two steps:
//
//   const value = await step(outer, { n })   // outer calls inner inside itself
//   await step(after, { value })
//
// `outer` is "do-not-repeat" and has no check: it is judged as a cut-off call. `inner` is
// "do-not-repeat" too, blocks on the gate "g1", and has a check that reads the evidence a test
// writes for its operation (`evidence/<operation>.json`): the stand-in for a receipt kept by a
// process that outlived the host. Text anywhere else is not evidence.
//
// The home directory comes from argv[2]. The test imports this file for the Start record type and
// the evidence path, so the host only starts when the file is run directly.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createNiwa } from "@niwa-labs/host";
import { plugin } from "@niwa-labs/plugin";
import { action, record } from "@niwa-labs/core";
import { counter, gate, stubAction } from "@niwa-labs/testing";
import { z } from "zod";

export const Start = record("nested-check-crash.start", z.object({ n: z.number() }), { open: true });

/** Where the evidence of one operation of `inner` is read from. */
export function evidenceFile(home: string, operation: string): string {
  return join(home, "evidence", `${encodeURIComponent(operation)}.json`);
}

export function makePlugin(home: string) {
  const innerCalls = counter(home, "inner");
  const inner = action("inner", {
    description: "Works until the gate opens; a cut-off call is checked from its evidence.",
    input: z.object({ n: z.number() }),
    output: z.object({ value: z.number() }),
    recovery: "do-not-repeat",
    effect: "write",
    async run(input) {
      innerCalls.hit();
      await gate(home, "g1").wait();
      return { value: input.n };
    },
    async check(operation) {
      try {
        const evidence = JSON.parse(readFileSync(evidenceFile(home, operation), "utf8")) as { value: number };
        return { status: "completed", value: { value: evidence.value } };
      } catch {
        return { status: "unknown" };
      }
    },
  });

  const outerCalls = counter(home, "outer");
  const outer = action("outer", {
    description: "Calls inner inside itself, then returns what inner gave.",
    input: z.object({ n: z.number() }),
    output: z.number(),
    recovery: "do-not-repeat",
    reentersOnNestedCheck: process.env.NESTED_CHECK_OPT_OUT !== "1",
    effect: "write",
    async run(input, ctx) {
      outerCalls.hit();
      const { value } = await ctx.step(inner, { n: input.n });
      return value * 10;
    },
  });

  const after = stubAction("after", {
    home,
    input: z.object({ value: z.number() }),
    output: z.number(),
    recovery: "repeat",
    effect: "write",
    operations: "after-values",
    result: (input) => input.value,
  });

  return plugin("nested-check-crash", (api) => {
    api.declare(Start);
    api.action(inner);
    api.action(outer);
    api.action(after);
    api.on(Start, async (data, step) => {
      const value = await step(outer, { n: data.n });
      await step(after, { value: value ?? -1 });
    });
  });
}

if (import.meta.main) {
  const home = process.argv[2];
  if (!home) {
    console.error("usage: bun nested-check-crash-host.ts <home>");
    process.exit(2);
  }
  const niwa = createNiwa({ home });
  niwa.use(makePlugin(home));
  await niwa.serve();
  process.on("SIGTERM", () => {
    void niwa.close().then(() => process.exit(0));
  });
}
