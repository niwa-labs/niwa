import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, requests, tempHome, testClock, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { hashScriptClosure } from "../src/closure.ts";
import { workflow } from "../src/index.ts";

const tempDirs: string[] = [];
const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "niwa-closure-test-"));
  tempDirs.push(dir);
  return dir;
}

function querySqlite<T>(homePath: string, sqlText: string, ...params: unknown[]): T[] {
  const db = new Database(join(homePath, "journal.db"), { readonly: true });
  try {
    return db.query(sqlText).all(...(params as [])) as T[];
  } finally {
    db.close();
  }
}

const Ping = record("ektest.ping", z.object({ tag: z.string() }));

async function setupHost() {
  const home = await tempHome();
  homes.push(home);
  let count = 0;

  const echo = action("ektest.echo", {
    description: "Echo tag",
    input: z.object({ tag: z.string() }),
    output: z.object({ tag: z.string(), n: z.number() }),
    recovery: "repeat",
    effect: "read",
    run: async ({ tag }) => {
      count += 1;
      return { tag, n: count };
    },
  });

  const host = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  host.use(requests());
  host.use(timers([]));
  host.use(
    plugin("ektest", (api) => {
      api.declare(Ping);
      api.action(echo);
    }),
  );
  host.use(workflow({ triggers: [Ping] }));
  await host.serve();
  hosts.push(host);
  const wf = (name: string) => actionName(`workflow.${name}`) as ActionName;
  return { home, host, wf };
}

test("hashScriptClosure hashes entry and transitive local imports and handles cycles", () => {
  const dir = makeTempDir();
  expect(hashScriptClosure(join(dir, "missing.ts"))).toBeUndefined();
  expect(hashScriptClosure(dir)).toBeUndefined();

  const data = join(dir, "data.json");
  const util = join(dir, "util.ts");
  const entry = join(dir, "entry.ts");
  writeFileSync(data, '{"v":1}\n');
  writeFileSync(util, 'import d from "./data.json"; export const v = d.v;\n');
  writeFileSync(entry, 'import { v } from "./util.ts"; export default v;\n');

  const h1 = hashScriptClosure(entry);
  expect(h1).toBeDefined();
  expect(h1!.files.length).toBe(3);

  writeFileSync(data, '{"v":2}\n');
  const h2 = hashScriptClosure(entry);
  expect(h2?.hash).not.toBe(h1?.hash);

  // Cycle determinism
  const a = join(dir, "a.ts");
  const b = join(dir, "b.ts");
  writeFileSync(a, 'import { y } from "./b.ts"; export const x = y;\n');
  writeFileSync(b, 'import { x } from "./a.ts"; export const y = x;\n');
  expect(hashScriptClosure(a)?.hash).toBe(hashScriptClosure(a)?.hash);
});

test("explicit niwa parameter and explicit short step keys work across actions, sleep, wait, and scopes", async () => {
  const { home, host, wf } = await setupHost();
  const file = join(home.path, "explicit-niwa.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "uses explicit (input, niwa) and short step keys",
        input: z.object({ name: z.string() }),
        output: z.object({ first: z.string(), second: z.string(), branchA: z.string(), branchB: z.string(), waited: z.string() }),
      },
      async (input, niwa) => {
        const a = await niwa.ektest.echo({ tag: input.name }, { key: "first" });
        await niwa.sleep("short-nap", 0);
        const b = await niwa.ektest.echo({ tag: a.tag + "-next" }, { label: "second" });
        const scoped = await niwa.scope("fanout", async (s) => {
          const left = s.start("left", () => niwa.ektest.echo({ tag: "L" }, { key: "fetch" }));
          const right = s.start("right", () => niwa.ektest.echo({ tag: "R" }, { key: "fetch" }));
          return { left: await left.value(), right: await right.value() };
        });
        const par = await niwa.parallel({
          a: () => niwa.ektest.echo({ tag: "PA" }, { key: "fetch" }),
          b: () => niwa.ektest.echo({ tag: "PB" }, { key: "fetch" }),
        });
        const w = await niwa.wait("ping-wait", "ektest.ping", { timeout: 0 });
        return {
          first: a.tag,
          second: b.tag,
          branchA: (scoped.left as { tag: string }).tag + "/" + (par.a as { tag: string }).tag,
          branchB: (scoped.right as { tag: string }).tag + "/" + (par.b as { tag: string }).tag,
          waited: "timedOut" in w ? "timedOut" : "got",
        };
      },
    );\n`,
  );

  const done = (await host.call(wf("start"), { file, args: { name: "alpha" }, wait: true, timeoutMs: 10_000 })) as {
    run: string;
    state: string;
    outcome?: { status: string; result?: Record<string, string> };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({
    first: "alpha",
    second: "alpha-next",
    branchA: "L/PA",
    branchB: "R/PB",
    waited: "timedOut",
  });

  const keys = querySqlite<{ key: string }>(
    home.path,
    "SELECT key FROM workflow_steps WHERE run_id = ? ORDER BY started_seq ASC",
    done.run,
  ).map((r) => r.key);
  expect(keys).toContain("label:first");
  expect(keys).toContain("label:short-nap");
  expect(keys).toContain("label:second");
  expect(keys).toContain("@fanout.left.label:fetch");
  expect(keys).toContain("@fanout.right.label:fetch");
  expect(keys).toContain("p1.a.label:fetch");
  expect(keys).toContain("p1.b.label:fetch");
  expect(keys).toContain("label:ping-wait");
});

test("duplicate explicit step key in the same branch fails with a clear error", async () => {
  const { home, host, wf } = await setupHost();
  const file = join(home.path, "dup-key.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "duplicate step key should fail clearly",
        output: z.string(),
      },
      async (_input, niwa) => {
        await niwa.ektest.echo({ tag: "one" }, { key: "same" });
        await niwa.ektest.echo({ tag: "two" }, { key: "same" });
        return "unreachable";
      },
    );\n`,
  );

  const settled = (await host.call(wf("start"), { file, wait: true, timeoutMs: 10_000 })) as {
    state: string;
    reason?: string;
  };
  expect(settled.state).toBe("paused");
  expect(settled.reason).toContain("same");
  expect(settled.reason).toContain("used twice");
});
