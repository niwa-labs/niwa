import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import type { ActionName, StoredRecord } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { harnessId, sessionId } from "@niwa-labs/harness";
import { SessionEventObserved } from "@niwa-labs/sessions/records";
import { createNiwa, eventually, requests, tempHome, testClock, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

const Go = record("latch.go", z.object({ tag: z.string() }));

function querySqlite<T>(homePath: string, sqlText: string, ...params: unknown[]): T[] {
  const db = new Database(join(homePath, "journal.db"), { readonly: true });
  try {
    return db.query(sqlText).all(...(params as [])) as T[];
  } finally {
    db.close();
  }
}

async function setup(opts: { parkAfterMs?: number } = {}) {
  const home = await tempHome();
  homes.push(home);
  const calls: string[] = [];
  let seqNum = 0;

  const readAct = action("latch.read", {
    description: "Read-only step",
    input: z.object({ tag: z.string() }),
    output: z.object({ tag: z.string(), n: z.number() }),
    recovery: "repeat",
    effect: "read",
    run: async ({ tag }) => {
      seqNum += 1;
      calls.push(`read:${tag}`);
      return { tag, n: seqNum };
    },
  });

  const writeAct = action("latch.write", {
    description: "Mutating write step",
    input: z.object({ tag: z.string() }),
    output: z.object({ tag: z.string(), n: z.number() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ tag }) => {
      seqNum += 1;
      calls.push(`write:${tag}`);
      return { tag, n: seqNum };
    },
  });

  const procRun = action("proc.run", {
    description: "Shell command",
    input: z.object({ cmd: z.string() }),
    output: z.object({ cmd: z.string(), n: z.number() }),
    recovery: "do-not-repeat",
    effect: "read", // Even if declared read, proc.run is always mutating per Decision §5!
    run: async ({ cmd }) => {
      seqNum += 1;
      calls.push(`proc:${cmd}`);
      return { cmd, n: seqNum };
    },
  });

  const agent = action("session.start.fake", {
    description: "Fake agent action",
    input: z.object({ prompt: z.string(), harness: z.string().optional(), label: z.string().optional() }),
    output: z.object({ answer: z.string(), n: z.number() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ prompt }) => {
      seqNum += 1;
      calls.push(`agent:${prompt}`);
      return { answer: prompt, n: seqNum };
    },
  });

  const startHost = async () => {
    const niwa = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
    niwa.use(requests());
    niwa.use(timers([]));
    niwa.use(
      plugin("latch", (api) => {
        api.declare(Go);
        api.action(readAct);
        api.action(writeAct);
        api.action(procRun);
        api.action(agent);
      }),
    );
    niwa.use(
      workflow({
        agentAction: agent,
        triggers: [Go],
        ...(opts.parkAfterMs === undefined ? {} : { parkAfterMs: opts.parkAfterMs }),
      }),
    );
    await niwa.serve();
    hosts.push(niwa);
    return niwa;
  };

  const host = await startHost();
  const call = <T>(h: Host, name: string, input: unknown): Promise<T> =>
    h.call(name as ActionName, input as never) as Promise<T>;
  const waitDone = async (h: Host, run: string): Promise<unknown> => {
    await eventually(async () => {
      const s = await call<{ state: string }>(h, "workflow.wait", { run, timeoutMs: 50 });
      return s.state === "finished";
    }, 15_000);
    const final = await call<{ outcome?: { status: string; result?: unknown } }>(h, "workflow.wait", { run, timeoutMs: 50 });
    return final.outcome?.result;
  };
  return { home, host, startHost, calls, call, waitDone };
}

test("read-only live step does NOT flip branch mutated latch; mutating step flips own branch ONLY and propagates on join", async () => {
  const t = await setup();
  const file = join(t.home.path, "branches.js");

  const makeScript = (readTag: string, branchATag: string) => `export default workflow({ uses: ["latch.*", "proc.*", "session.*"], output: z.json() }, async () => {
  const pre = await niwa.latch.read({ tag: "${readTag}" }, { label: "pre" });
  const afterRead = await niwa.latch.read({ tag: "const-read" }, { label: "after-read" });
  const par = await scope("work", undefined, async (s) => {
    s.start("a", async () => {
      await niwa.latch.write({ tag: "${branchATag}" });
      return (await ask({}, "run tests")).n;
    });
    s.start("b", async () => {
      return (await ask({}, "review sibling")).n;
    });
    return await s.rest();
  });
  const postJoin = await ask({ label: "post" }, "review diff");
  return { pre: pre.n, afterRead: afterRead.n, a: par.a.value, b: par.b.value, post: postJoin.n };
});`;

  await writeFile(file, makeScript("v1", "w1"));
  const run1 = (await t.call<{ run: string }>(t.host, "workflow.start", { file })).run;
  const r1 = (await t.waitDone(t.host, run1)) as Record<string, number>;
  expect(r1.pre).toBe(1);
  expect(r1.afterRead).toBe(2);

  // Verify Drizzle tables were populated atomically.
  const runRows = querySqlite<{ run_id: string; status: string }>(t.home.path, "SELECT run_id, status FROM workflow_runs WHERE run_id = ?", run1);
  expect(runRows).toEqual([{ run_id: run1, status: "done" }]);
  const stepRows = querySqlite<{ key: string }>(t.home.path, "SELECT key FROM workflow_steps WHERE run_id = ?", run1);
  expect(stepRows.length).toBeGreaterThanOrEqual(5);

  // Case 1: Only the read-only `pre` step changes. `afterRead`, both parallel branches, and `postJoin` MUST stay cached!
  t.calls.length = 0;
  await writeFile(file, makeScript("v2", "w1"));
  const rev1 = await t.call<{ run: string }>(t.host, "workflow.revise", { run: run1 });
  const r2 = (await t.waitDone(t.host, rev1.run)) as Record<string, number>;
  expect(t.calls).toEqual(["read:v2"]);
  expect(r2.afterRead).toBe(r1.afterRead);
  expect(r2.a).toBe(r1.a);
  expect(r2.b).toBe(r1.b);
  expect(r2.post).toBe(r1.post);

  // Root branch of rev1 must have mutated = 0 in SQLite.
  const branchesRev1 = querySqlite<{ branch_id: string; mutated: number }>(
    t.home.path,
    "SELECT branch_id, mutated FROM workflow_branches WHERE run_id = ? ORDER BY branch_id",
    rev1.run,
  );
  expect(branchesRev1.every((b) => b.mutated === 0)).toBe(true);

  // Case 2: Mutating step in branch `a` changes -> flips mutated=1 in `@work.a` ONLY, NOT `@work.b`.
  // Constant-prompt "run tests" in `@work.a` runs live; `@work.b` stays cached; after join, parent inherits mutated=1 so "review diff" runs live!
  t.calls.length = 0;
  await writeFile(file, makeScript("v2", "w2"));
  const rev2 = await t.call<{ run: string }>(t.host, "workflow.revise", { run: rev1.run });
  const r3 = (await t.waitDone(t.host, rev2.run)) as Record<string, number>;
  expect(t.calls).toEqual(["write:w2", "agent:run tests", "agent:review diff"]);
  expect(r3.b).toBe(r1.b);
  expect(r3.a).toBeGreaterThan(r1.a);
  expect(r3.post).toBeGreaterThan(r1.post);

  const branchesRev2 = Object.fromEntries(
    querySqlite<{ branch_id: string; mutated: number }>(
      t.home.path,
      "SELECT branch_id, mutated FROM workflow_branches WHERE run_id = ?",
      rev2.run,
    ).map((b) => [b.branch_id, b.mutated]),
  );
  expect(branchesRev2["@work.a"]).toBe(1);
  expect(branchesRev2["@work.b"]).toBe(0);
  expect(branchesRev2[""]).toBe(1);
}, 30_000);

test("persisted branch mutated latch and race winner survive cold park and host restart", async () => {
  const t = await setup({ parkAfterMs: 30 });
  const file = join(t.home.path, "cold-park.js");

  await writeFile(
    file,
    `export default workflow({ uses: ["latch.*", "proc.*", "session.*", "niwa.records.read"], output: z.json() }, async () => {
  const won = await race("pick", {
    fast: async () => (await niwa.latch.read({ tag: "winner" })).n,
    slow: async () => { await wait("latch.go", { filter: { tag: "never" } }); return 999; },
  });
  await niwa.proc.run({ cmd: "echo build" }, { label: "build" });
  await wait("latch.go", { filter: { tag: "resume" }, label: "gate" });
  const after = await ask({ label: "after" }, "run tests");
  return { won, after: after.n };
});`,
  );

  const run = (await t.call<{ run: string }>(t.host, "workflow.start", { file })).run;

  // Wait until the gate wait is persisted in `workflow_waits`.
  await eventually(
    () =>
      querySqlite<{ key: string }>(t.home.path, "SELECT key FROM workflow_waits WHERE run_id = ?", run).some(
        (w) => w.key === "label:gate",
      ),
    15_000,
    "workflow_waits row should exist for gate",
  );

  // Confirm `workflow_branches` already persisted mutated=1 (from proc.run) AND `race` winner is in `workflow_steps`!
  const rootBefore = querySqlite<{ mutated: number }>(
    t.home.path,
    "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''",
    run,
  );
  expect(rootBefore).toEqual([{ mutated: 1 }]);
  const raceRows = querySqlite<{ key: string; outcome_json: string }>(
    t.home.path,
    "SELECT key, outcome_json FROM workflow_steps WHERE run_id = ? AND action = 'workflow.race'",
    run,
  );
  expect(raceRows.length).toBe(1);
  expect(JSON.parse(raceRows[0]!.outcome_json)).toMatchObject({ status: "completed", value: { key: "fast" } });

  // Shut down host completely and restart from SQLite!
  await t.host.close();
  hosts.length = 0;
  const callsBeforeRestart = [...t.calls];
  const host2 = await t.startHost();

  // Emit `latch.go` to wake the cold-parked run after restart.
  await host2.emit(Go, { tag: "resume" });
  const result = (await t.waitDone(host2, run)) as { won: { key: string; value: number }; after: number };
  expect(result.won.key).toBe("fast");
  expect(result.won.value).toBe(1);
  // Winner was replayed deterministically without re-calling `latch.read` or `proc.run`!
  expect(t.calls.slice(callsBeforeRestart.length)).toEqual(["agent:run tests"]);

  // Waits table is now empty for this run.
  const remainingWaits = querySqlite<{ id: string }>(t.home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", run);
  expect(remainingWaits).toEqual([]);
}, 30_000);

test("workflow.stop atomically clears pending workflow_waits rows in SQLite", async () => {
  const t = await setup({ parkAfterMs: 30 });
  const file = join(t.home.path, "stop-waits.js");

  await writeFile(
    file,
    `export default workflow({ uses: ["niwa.records.read"], output: z.json() }, async () => {
  return await scope("s", undefined, async (s) => {
    s.start("a", async () => await wait("latch.go", { filter: { tag: "a" } }));
    s.start("b", async () => await wait("latch.go", { filter: { tag: "b" } }));
    return await s.rest();
  });
});`,
  );

  const run = (await t.call<{ run: string }>(t.host, "workflow.start", { file })).run;

  await eventually(
    () => querySqlite<{ key: string }>(t.home.path, "SELECT key FROM workflow_waits WHERE run_id = ?", run).length === 2,
    15_000,
    "both waits should be recorded in workflow_waits",
  );

  // Stop branch `@s.a`: its wait row must be atomically deleted while `@s.b` stays!
  await t.call(t.host, "workflow.stop", { run, at: "@s.a", reason: "cancel branch a" });
  const afterStopA = querySqlite<{ key: string }>(t.home.path, "SELECT key FROM workflow_waits WHERE run_id = ?", run);
  expect(afterStopA.length).toBe(1);
  expect(afterStopA[0]!.key.startsWith("@s.b.")).toBe(true);

  // Stop whole run: all pending waits cleared and status is cancelled.
  await t.call(t.host, "workflow.cancel", { run });
  const afterCancel = querySqlite<{ key: string }>(t.home.path, "SELECT key FROM workflow_waits WHERE run_id = ?", run);
  expect(afterCancel).toEqual([]);
  const runRow = querySqlite<{ status: string }>(t.home.path, "SELECT status FROM workflow_runs WHERE run_id = ?", run);
  expect(runRow).toEqual([{ status: "cancelled" }]);
}, 30_000);

test("workflow_versions and workflow_installations are persisted in Drizzle tables", async () => {
  const t = await setup();
  const file = join(t.home.path, "sub-wf.js");
  await writeFile(
    file,
    `export default workflow({ description: "Sample triggered workflow", on: [{ type: "latch.go" }], uses: ["latch.read"], output: z.json() }, async (ev) => {
  return await niwa.latch.read({ tag: ev.data.tag });
});`,
  );

  const reg = await t.call<{ id: string; version: string }>(t.host, "workflow.register", { file });
  const verRows = querySqlite<{ workflow_id: string; version: string; is_latest: number }>(
    t.home.path,
    "SELECT workflow_id, version, is_latest FROM workflow_versions WHERE workflow_id = ?",
    reg.id,
  );
  expect(verRows).toEqual([{ workflow_id: reg.id, version: reg.version, is_latest: 1 }]);

  const inst = await t.call<{ id: string }>(t.host, "workflow.install", { id: reg.id, description: "Listen for go" });
  const instRows = querySqlite<{ id: string; workflow_id: string; removed_seq: number | null }>(
    t.home.path,
    "SELECT id, workflow_id, removed_seq FROM workflow_installations WHERE id = ?",
    inst.id,
  );
  expect(instRows).toEqual([{ id: inst.id, workflow_id: reg.id, removed_seq: null }]);

  await t.call(t.host, "workflow.uninstall", { id: inst.id });
  const removedRows = querySqlite<{ removed_seq: number | null }>(
    t.home.path,
    "SELECT removed_seq FROM workflow_installations WHERE id = ?",
    inst.id,
  );
  expect(removedRows[0]!.removed_seq).not.toBeNull();
}, 30_000);

test("SessionEventObserved classifies read-only agent turns as non-mutating and edit/shell turns as mutating", async () => {
  const home = await tempHome();
  homes.push(home);
  let seqNum = 0;
  let emitEvents: ((ref: string, kind: "read-only" | "mutating") => void) | undefined;

  const sessionStartFake = action("session.start.obs", {
    description: "Observable agent turn",
    input: z.object({ prompt: z.string(), harness: z.string().optional(), label: z.string().optional() }),
    output: z.object({ session: z.string(), ref: z.string(), answer: z.string(), n: z.number() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ prompt }) => {
      seqNum += 1;
      const ref = `obs native-${String(seqNum)}`;
      emitEvents?.(ref, prompt.includes("edit") ? "mutating" : "read-only");
      return { session: `s-obs${String(seqNum)}`, ref, answer: prompt, n: seqNum };
    },
  });

  const readAct = action("latch.read", {
    description: "Read-only step",
    input: z.object({ tag: z.string() }),
    output: z.object({ tag: z.string(), n: z.number() }),
    recovery: "repeat",
    effect: "read",
    run: async ({ tag }) => {
      seqNum += 1;
      return { tag, n: seqNum };
    },
  });

  const niwa = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  niwa.use(requests());
  niwa.use(timers([]));
  niwa.use(
    plugin("obs-harness", (api) => {
      api.action(sessionStartFake);
      api.action(readAct);
      emitEvents = (ref, kind) => {
        const parts = ref.split(" ");
        const id = sessionId(harnessId(parts[0]!), parts[1]!);
        for (const offer of api.offers({ kind: "offer", name: "signal.handler", reader: "host" } as never) as Array<{ value: { signal: unknown; run: (p: unknown) => void } }>) {
          if (offer.value.signal !== SessionEventObserved) continue;
          offer.value.run({ session: ref, id, turn: 1, event: { kind: "tool-call", name: "Read", category: "read" } });
          if (kind === "mutating") {
            offer.value.run({ session: ref, id, turn: 1, event: { kind: "tool-call", name: "Edit", category: "edit" } });
          }
          offer.value.run({ session: ref, id, turn: 1, event: { kind: "assistant", text: "done" } });
        }
      };
    }),
  );
  niwa.use(workflow({ agentAction: sessionStartFake }));
  await niwa.serve();
  hosts.push(niwa);

  const file = join(home.path, "obs.js");
  const makeScript = (p: string) => `export default workflow({ uses: ["latch.*", "session.*"], output: z.json() }, async () => {
  const a = await ask({ label: "turn" }, "${p}");
  const b = await niwa.latch.read({ tag: "check" }, { label: "check" });
  return { a: a.n, b: b.n };
});`;

  const call = <T>(name: string, input: unknown): Promise<T> => niwa.call(name as ActionName, input as never) as Promise<T>;
  const waitDone = async (run: string) => {
    await eventually(async () => (await call<{ state: string }>("workflow.wait", { run, timeoutMs: 50 })).state === "finished", 15_000);
    return (await call<{ outcome?: { result?: unknown } }>("workflow.wait", { run, timeoutMs: 50 })).outcome?.result as { a: number; b: number };
  };

  await writeFile(file, makeScript("inspect v1"));
  const run1 = (await call<{ run: string }>("workflow.start", { file })).run;
  const r1 = await waitDone(run1);

  // Change prompt to another READ-ONLY turn: mutated stays 0 -> downstream `check` stays CACHED!
  await writeFile(file, makeScript("inspect v2"));
  const rev1 = await call<{ run: string }>("workflow.revise", { run: run1 });
  const r2 = await waitDone(rev1.run);
  expect(r2.a).toBeGreaterThan(r1.a);
  expect(r2.b).toBe(r1.b);
  expect(querySqlite<{ mutated: number }>(home.path, "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''", rev1.run)).toEqual([{ mutated: 0 }]);

  // Change prompt to a MUTATING turn (Edit tool): mutated flips to 1 -> downstream `check` runs LIVE!
  await writeFile(file, makeScript("edit file"));
  const rev2 = await call<{ run: string }>("workflow.revise", { run: rev1.run });
  const r3 = await waitDone(rev2.run);
  expect(r3.a).toBeGreaterThan(r2.a);
  expect(r3.b).toBeGreaterThan(r2.b);
  expect(querySqlite<{ mutated: number }>(home.path, "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''", rev2.run)).toEqual([{ mutated: 1 }]);
}, 30_000);

test("opaque activity/tool-result events trip mutated = 1; empty session.start + startTurn with read-only tools leaves mutated = 0", async () => {
  const home = await tempHome();
  homes.push(home);
  let seqNum = 0;
  let emitEvents: ((ref: string, turn: number, mode: "opaque-activity" | "opaque-result" | "readonly-turn") => void) | undefined;

  const sessionStartFake = action("session.start.obs2", {
    description: "Fake session start supporting empty open and one-shot prompt",
    input: z.object({ prompt: z.string().optional(), harness: z.string().optional(), label: z.string().optional() }),
    output: z.object({ session: z.string(), ref: z.string(), answer: z.string().optional(), n: z.number() }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ prompt }) => {
      seqNum += 1;
      const ref = `obs2 native-${String(seqNum)}`;
      if (prompt !== undefined && prompt !== "") {
        emitEvents?.(ref, 1, prompt.includes("result") ? "opaque-result" : "opaque-activity");
      }
      return { session: `s-obs2-${String(seqNum)}`, ref, ...(prompt === undefined ? {} : { answer: prompt }), n: seqNum };
    },
  });

  const sessionTurnSendFake = action("session.turn-send", {
    description: "Fake non-blocking turn send",
    input: z.object({ session: z.string(), message: z.string() }),
    output: z.object({
      receipt: z.object({ status: z.literal("started"), turn: z.number() }),
      handle: z.object({ session: z.string(), operation: z.string(), turn: z.number() }),
    }),
    recovery: "do-not-repeat",
    effect: "write",
    run: async ({ session }) => {
      seqNum += 1;
      return {
        receipt: { status: "started" as const, turn: 1 },
        handle: { session, operation: `op-${String(seqNum)}`, turn: 1 },
      };
    },
  });

  const sessionTurnWaitFake = action("session.turn-wait", {
    description: "Fake turn wait emitting read-only tool event",
    input: z.object({ session: z.string(), operation: z.string(), turn: z.number().optional() }),
    output: z.object({ status: z.literal("completed"), value: z.string() }),
    recovery: "repeat",
    effect: "read",
    run: async ({ session, turn }) => {
      emitEvents?.(session, turn ?? 1, "readonly-turn");
      return { status: "completed" as const, value: "inspected" };
    },
  });

  const sessionEndFake = action("session.end", {
    description: "Fake session end",
    input: z.object({ session: z.string(), reason: z.string() }),
    output: z.object({ ended: z.boolean() }),
    recovery: "repeat",
    effect: "read",
    run: async () => ({ ended: true }),
  });

  const niwa = createNiwa({ home: home.path, clock: testClock(1_700_000_000_000) });
  niwa.use(requests());
  niwa.use(timers([]));
  niwa.use(
    plugin("obs2-harness", (api) => {
      api.action(sessionStartFake);
      api.action(sessionTurnSendFake);
      api.action(sessionTurnWaitFake);
      api.action(sessionEndFake);
      emitEvents = (ref, turn, mode) => {
        const id = sessionId(harnessId("obs2"), ref.replace(/^obs2 /, ""));
        for (const offer of api.offers({ kind: "offer", name: "signal.handler", reader: "host" } as never) as Array<{ value: { signal: unknown; run: (p: unknown) => void } }>) {
          if (offer.value.signal !== SessionEventObserved) continue;
          if (mode === "opaque-activity") {
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-started", turn, at: 1 } });
            offer.value.run({ session: ref, id, turn, event: { kind: "activity", at: 2, tool: "bash" } });
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-ended", turn, at: 3 } });
          } else if (mode === "opaque-result") {
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-started", turn, at: 1 } });
            offer.value.run({ session: ref, id, turn, event: { kind: "tool-result", name: "bash", ok: true } });
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-ended", turn, at: 3 } });
          } else {
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-started", turn, at: 1 } });
            offer.value.run({ session: ref, id, turn, event: { kind: "tool-call", name: "Read", category: "read" } });
            offer.value.run({ session: ref, id, turn, event: { kind: "tool-result", name: "Read", category: "read", ok: true } });
            offer.value.run({ session: ref, id, turn, event: { kind: "turn-ended", turn, at: 3 } });
          }
        }
      };
    }),
  );
  niwa.use(workflow({ agentAction: sessionStartFake }));
  await niwa.serve();
  hosts.push(niwa);

  const call = <T>(name: string, input: unknown): Promise<T> => niwa.call(name as ActionName, input as never) as Promise<T>;
  const waitDone = async (run: string) => {
    await eventually(async () => (await call<{ state: string }>("workflow.wait", { run, timeoutMs: 50 })).state === "finished", 15_000);
  };

  // 1. Opaque `activity { tool: "bash" }` (no category) flips mutated = 1.
  const opaqueFile = join(home.path, "opaque-activity.ts");
  await writeFile(
    opaqueFile,
    `export default workflow({ output: z.string() }, async (_input, niwa) => {
      const r = await niwa.ask({ key: "t" }, "run bash");
      return r.answer;
    });\n`,
  );
  const runOpaque = (await call<{ run: string }>("workflow.start", { file: opaqueFile })).run;
  await waitDone(runOpaque);
  expect(querySqlite<{ mutated: number }>(home.path, "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''", runOpaque)).toEqual([{ mutated: 1 }]);

  // 2. Opaque `tool-result { name: "bash" }` (no category) flips mutated = 1.
  const opaqueResFile = join(home.path, "opaque-result.ts");
  await writeFile(
    opaqueResFile,
    `export default workflow({ output: z.string() }, async (_input, niwa) => {
      const r = await niwa.ask({ key: "t" }, "tool result");
      return r.answer;
    });\n`,
  );
  const runOpaqueRes = (await call<{ run: string }>("workflow.start", { file: opaqueResFile })).run;
  await waitDone(runOpaqueRes);
  expect(querySqlite<{ mutated: number }>(home.path, "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''", runOpaqueRes)).toEqual([{ mutated: 1 }]);

  // 3. Empty `sessions.open` + `startTurn` (`session.turn-send`) + read-only `turn.wait()` keeps mutated = 0!
  const stepSessionFile = join(home.path, "step-session-readonly.ts");
  await writeFile(
    stepSessionFile,
    `export default workflow({ output: z.string() }, async (_input, niwa) => {
      await using s = await niwa.sessions.open({ key: "open" });
      const turn = await s.startTurn("inspect repo", { key: "send" });
      return await turn.wait({ key: "wait" });
    });\n`,
  );
  const runReadOnly = (await call<{ run: string }>("workflow.start", { file: stepSessionFile })).run;
  await waitDone(runReadOnly);
  expect(querySqlite<{ mutated: number }>(home.path, "SELECT mutated FROM workflow_branches WHERE run_id = ? AND branch_id = ''", runReadOnly)).toEqual([{ mutated: 0 }]);
}, 30_000);
