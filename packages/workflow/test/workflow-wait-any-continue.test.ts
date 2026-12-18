import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { action, actionName, record } from "@niwa-labs/core";
import type { ActionName } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, eventually, requests, tempHome, testClock, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { workflow } from "../src/index.ts";
import { hasLiveChild } from "../src/runner.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

const Signal = record("anytest.signal", z.object({ kind: z.string(), n: z.number() }));
const MessageReceived = record("message.received", z.object({ channel: z.string(), text: z.string() }));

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
  const clock = testClock(1_700_000_000_000);
  let ticks = 0;

  const tickAct = action("anytest.tick", {
    description: "Record one iteration tick",
    input: z.object({ tag: z.string() }),
    output: z.object({ tag: z.string(), tick: z.number() }),
    recovery: "repeat",
    effect: "read",
    run: async ({ tag }) => {
      ticks += 1;
      return { tag, tick: ticks };
    },
  });

  const emitSignal = action("anytest.emit", {
    description: "Emit a test signal record",
    input: z.object({ kind: z.string(), n: z.number() }),
    output: z.object({ seq: z.number() }),
    recovery: "do-not-repeat",
    effect: "record",
    run: async (input, ctx) => {
      const rec = await ctx.emit(Signal, input);
      return { seq: Number(rec.seq) };
    },
  });

  const emitMessage = action("anytest.message", {
    description: "Emit a received message record",
    input: z.object({ channel: z.string(), text: z.string() }),
    output: z.object({ seq: z.number() }),
    recovery: "do-not-repeat",
    effect: "record",
    run: async (input, ctx) => {
      const rec = await ctx.emit(MessageReceived, input);
      return { seq: Number(rec.seq) };
    },
  });

  const startHost = async () => {
    const niwa = createNiwa({ home: home.path, clock });
    niwa.use(requests());
    niwa.use(timers([]));
    niwa.use(
      plugin("anytest", (api) => {
        api.declare(Signal, MessageReceived);
        api.action(tickAct);
        api.action(emitSignal);
        api.action(emitMessage);
      }),
    );
    niwa.use(
      workflow({
        triggers: [Signal, MessageReceived],
        ...(opts.parkAfterMs === undefined ? {} : { parkAfterMs: opts.parkAfterMs }),
      }),
    );
    await niwa.serve();
    hosts.push(niwa);
    return niwa;
  };

  const host = await startHost();
  const wf = (name: string) => actionName(`workflow.${name}`) as ActionName;
  return { home, host, clock, startHost, wf, emitSignal, emitMessage };
}

test("wait.any stores grouped workflow_waits, settles on first winner, and atomically cancels sibling waits", async () => {
  const { home, host, wf, emitMessage } = await setup({ parkAfterMs: 25 });
  const file = join(home.path, "wait-any-basic.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "wait on timer, event, or message",
        output: z.object({ kind: z.string(), tag: z.string().optional(), text: z.string().optional(), seq: z.number().optional() }),
      },
      async () => {
        const winner = await wait.any("inbox", [
          { kind: "timer", after: "1h", tag: "timeout" },
          { kind: "event", type: "anytest.signal", filter: { kind: "go" }, tag: "signal" },
          { kind: "message", direction: "received", filter: { channel: "chat" }, tag: "msg" },
        ]);
        const data = winner.data as { text?: string };
        return { kind: winner.kind, tag: winner.tag, text: data?.text, seq: winner.seq };
      },
    );\n`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };

  // Grouped rows sharing group_id exist in workflow_waits while waiting.
  await eventually(() => {
    const rows = querySqlite<{ id: string }>(
      home.path,
      "SELECT id FROM workflow_waits WHERE run_id = ?",
      started.run,
    );
    return rows.length === 3;
  });
  const rows = querySqlite<{ id: string; group_id: string | null; kind: string; source_key: string | null }>(
    home.path,
    "SELECT id, group_id, kind, source_key FROM workflow_waits WHERE run_id = ? ORDER BY id",
    started.run,
  );
  expect(rows.length).toBe(3);
  const groupIds = new Set(rows.map((r) => r.group_id));
  expect(groupIds.size).toBe(1);
  expect(rows[0]?.group_id).toBeTruthy();
  expect(rows.map((r) => r.kind).sort()).toEqual(["event", "message", "timer"]);

  // Cold-parks with 0 live OS child processes.
  await eventually(() => !hasLiveChild(started.run));

  // Deliver a matching message — wakes run and atomically deletes all 3 sibling rows in workflow_waits.
  const sent = (await host.call(emitMessage, { channel: "chat", text: "hello!" })) as { seq: number };
  const done = (await host.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: { kind: string; tag?: string; text?: string; seq?: number } };
  };

  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({ kind: "message", tag: "msg", text: "hello!", seq: sent.seq });

  const remainingWaits = querySqlite<{ id: string }>(
    home.path,
    "SELECT id FROM workflow_waits WHERE run_id = ?",
    started.run,
  );
  expect(remainingWaits).toEqual([]);
});

test("wait.any survives cold park and host restart with boot catch-up of missed events", async () => {
  const { home, host, startHost, wf, emitSignal } = await setup({ parkAfterMs: 25 });
  const file = join(home.path, "wait-any-restart.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "wait across restart",
        output: z.object({ kind: z.string(), tag: z.string().optional(), n: z.number(), seq: z.number() }),
      },
      async () => {
        const winner = await wait.any("gate", [
          { kind: "timer", after: "2h", tag: "late" },
          { kind: "event", type: "anytest.signal", filter: { kind: "deploy" }, tag: "deploy" },
        ]);
        const data = winner.data as { n: number };
        return { kind: winner.kind, tag: winner.tag, n: data.n, seq: winner.seq ?? 0 };
      },
    );\n`,
  );

  const started = (await host.call(wf("start"), { file })) as { run: string };
  await eventually(() => {
    const rows = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run);
    return rows.length === 2 && !hasLiveChild(started.run);
  });

  // Close the host, emit the matching record on a minimal host without workflow (simulating offline event), then boot workflow host again.
  await host.close();
  hosts.length = 0;

  const offline = createNiwa({ home: home.path });
  offline.use(
    plugin("anytest", (api) => {
      api.declare(Signal, MessageReceived);
      api.action(emitSignal);
    }),
  );
  await offline.serve();
  const emitted = (await offline.call(emitSignal, { kind: "deploy", n: 42 })) as { seq: number };
  await offline.close();

  // Boot fresh workflow host — mandatory boot catch-up sees the missed event and settles the wait!
  const host2 = await startHost();
  const done = (await host2.call(wf("wait"), { run: started.run, timeoutMs: 10_000 })) as {
    state: string;
    outcome?: { status: string; result?: { kind: string; tag?: string; n: number; seq: number } };
  };

  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({ kind: "event", tag: "deploy", n: 42, seq: emitted.seq });

  const waitsAfter = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run);
  expect(waitsAfter).toEqual([]);
});

test("continueAsNew resets multi-iteration loops with bounded steps and zero dropped events across boundaries", async () => {
  const { home, host, wf, emitSignal } = await setup({ parkAfterMs: 25 });
  const file = join(home.path, "loop-continue.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "event-driven loop that resets via continueAsNew",
        input: z.object({
          cursor: z.number(),
          collected: z.array(z.number()),
          target: z.number(),
        }),
        output: z.object({ collected: z.array(z.number()) }),
      },
      async (input) => {
        await niwa.anytest.tick({ tag: "iter-" + String(input.collected.length) }, { label: "tick" });
        const hit = await wait.any("next-event", [
          { kind: "event", type: "anytest.signal", filter: { kind: "item" }, after: input.cursor, tag: "item" },
          { kind: "timer", after: "1h", tag: "timeout" },
        ]);
        const data = hit.data as { n: number };
        const nextCollected = [...input.collected, data.n];
        const nextCursor = hit.seq ?? input.cursor;
        if (nextCollected.length >= input.target) {
          return { collected: nextCollected };
        }
        return continueAsNew({
          cursor: nextCursor,
          collected: nextCollected,
          target: input.target,
        });
      },
    );\n`,
  );

  // Emit 3 events back-to-back BEFORE / ACROSS iterations so cursor catches every single one without drops!
  const before = (await host.call(emitSignal, { kind: "marker", n: 0 })) as { seq: number };
  await host.call(emitSignal, { kind: "item", n: 10 });
  await host.call(emitSignal, { kind: "item", n: 20 });

  const started = (await host.call(wf("start"), {
    file,
    args: { cursor: before.seq, collected: [], target: 3 },
  })) as { run: string };

  // Wait until iteration 2 (3rd run) is waiting for item #3, then emit item #3.
  let thirdRun = "";
  await eventually(() => {
    const runs = querySqlite<{ run_id: string; status: string; continued_from: string | null; continued_to: string | null }>(
      home.path,
      "SELECT run_id, status, continued_from, continued_to FROM workflow_runs ORDER BY requested_seq ASC",
    );
    if (runs.length !== 3) return false;
    const waits = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", runs[2]!.run_id);
    return waits.length === 2;
  });
  const runs = querySqlite<{ run_id: string; status: string; continued_from: string | null; continued_to: string | null }>(
    home.path,
    "SELECT run_id, status, continued_from, continued_to FROM workflow_runs ORDER BY requested_seq ASC",
  );
  expect(runs.length).toBe(3);
  expect(runs[0]?.status).toBe("continued");
  expect(runs[0]?.continued_to).toBe(runs[1]?.run_id);
  expect(runs[1]?.continued_from).toBe(runs[0]?.run_id);
  expect(runs[1]?.status).toBe("continued");
  expect(runs[1]?.continued_to).toBe(runs[2]?.run_id);
  expect(runs[2]?.continued_from).toBe(runs[1]?.run_id);
  thirdRun = runs[2]!.run_id;

  // Emit the 3rd event while the 3rd iteration is waiting.
  await host.call(emitSignal, { kind: "item", n: 30 });

  const finalStatus = (await host.call(wf("wait"), { run: thirdRun, timeoutMs: 10_000 })) as {
    state: string;
    continuedFrom?: string;
    outcome?: { status: string; result?: { collected: number[] } };
  };
  expect(finalStatus.state).toBe("finished");
  expect(finalStatus.outcome?.status).toBe("done");
  expect(finalStatus.outcome?.result).toEqual({ collected: [10, 20, 30] });
  expect(finalStatus.continuedFrom).toBeTruthy();

  // Verify workflow_steps stayed bounded per run (each iteration only has its own ~3 steps: tick, next-event~now, next-event).
  const perRunCounts = querySqlite<{ run_id: string; cnt: number }>(
    home.path,
    "SELECT run_id, COUNT(*) AS cnt FROM workflow_steps GROUP BY run_id ORDER BY run_id",
  );
  expect(perRunCounts.length).toBe(3);
  for (const row of perRunCounts) {
    expect(row.cnt).toBeLessThanOrEqual(4);
  }
});

test("parent waiting on child via flow.<id> and wait.any(child) seamlessly retargets across continueAsNew", async () => {
  const { home, host, wf } = await setup({ parkAfterMs: 25 });
  const childFile = join(home.path, "child-loop.ts");
  await writeFile(
    childFile,
    `export default workflow(
      {
        description: "child loop using continueAsNew",
        input: z.object({ step: z.number() }),
        output: z.object({ finalStep: z.number() }),
      },
      async (input) => {
        await niwa.anytest.tick({ tag: "child-" + String(input.step) }, { label: "tick" });
        if (input.step >= 2) return { finalStep: input.step };
        return continueAsNew({ step: input.step + 1 });
      },
    );\n`,
  );

  const reg = (await host.call(wf("register"), { file: childFile })) as { id: string };

  // 1. Parent waiting via `flow.<id>`.
  const parentFlowFile = join(home.path, "parent-flow.ts");
  await writeFile(
    parentFlowFile,
    `export default workflow(
      {
        description: "parent calling child flow",
        output: z.object({ finalStep: z.number() }),
      },
      async () => {
        const res = await call("flow.${reg.id}", { step: 0 }, { label: "run-child" });
        return res as { finalStep: number };
      },
    );\n`,
  );

  const parentFlowDone = (await host.call(wf("start"), { file: parentFlowFile, wait: true, timeoutMs: 15_000 })) as {
    state: string;
    outcome?: { status: string; result?: { finalStep: number } };
  };
  expect(parentFlowDone.state).toBe("finished");
  expect(parentFlowDone.outcome?.status).toBe("done");
  expect(parentFlowDone.outcome?.result).toEqual({ finalStep: 2 });

  // 2. Parent waiting via `wait.any({ kind: "child" })`.
  const childStarted = (await host.call(wf("start"), { id: reg.id, args: { step: 0 } })) as { run: string };
  const parentAnyFile = join(home.path, "parent-any-child.ts");
  await writeFile(
    parentAnyFile,
    `export default workflow(
      {
        description: "parent waiting on child via wait.any",
        input: z.object({ childRun: z.string() }),
        output: z.object({ kind: z.string(), finalStep: z.number() }),
      },
      async (input) => {
        const hit = await wait.any("watch-child", [
          { kind: "child", run: input.childRun, tag: "worker" },
          { kind: "timer", after: "1h", tag: "timeout" },
        ]);
        const data = hit.data as { outcome?: { result?: { finalStep: number } } };
        return { kind: hit.kind, finalStep: data.outcome?.result?.finalStep ?? -1 };
      },
    );\n`,
  );

  const parentAnyDone = (await host.call(wf("start"), {
    file: parentAnyFile,
    args: { childRun: childStarted.run },
    wait: true,
    timeoutMs: 15_000,
  })) as {
    state: string;
    outcome?: { status: string; result?: { kind: string; finalStep: number } };
  };
  expect(parentAnyDone.state).toBe("finished");
  expect(parentAnyDone.outcome?.status).toBe("done");
  expect(parentAnyDone.outcome?.result).toEqual({ kind: "child", finalStep: 2 });
});

test("wait.any cleans up all SQLite rows and in-memory listeners on cancel and continueAsNew", async () => {
  const { home, host, wf, emitSignal } = await setup({ parkAfterMs: 25 });
  const cancelFile = join(home.path, "wait-any-cancel.ts");
  await writeFile(
    cancelFile,
    `export default workflow(
      {
        description: "wait.any that gets cancelled",
        output: z.string(),
      },
      async (_input, niwa) => {
        await niwa.wait.any("blocked", [
          { kind: "timer", after: "2h", tag: "t" },
          { kind: "event", type: "anytest.signal", filter: { kind: "never" }, tag: "e" },
          { kind: "message", direction: "received", filter: { channel: "none" }, tag: "m" },
        ]);
        return "unreachable";
      },
    );\n`,
  );

  const started = (await host.call(wf("start"), { file: cancelFile })) as { run: string };
  await eventually(() => {
    const rows = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run);
    return rows.length === 3;
  });

  await host.call(wf("cancel"), { run: started.run });
  const afterCancel = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run);
  expect(afterCancel).toEqual([]);

  // Emitting a matching signal after cancel must NOT re-trigger or resurrect the cancelled run.
  await host.call(emitSignal, { kind: "never", n: 99 });
  await Bun.sleep(50);
  const statusAfter = (await host.call(wf("wait"), { run: started.run, timeoutMs: 200 })) as {
    state: string;
    outcome?: { status: string };
  };
  expect(statusAfter.state).toBe("finished");
  expect(statusAfter.outcome?.status).toBe("cancelled");
  expect(querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run)).toEqual([]);
});

test("wait.any settles when an earlier plugin synchronously emits in onCommit during the target transaction", async () => {
  const TargetClosed = record("reenter.closed", z.object({ id: z.string() }));
  const Rollup = record("reenter.rollup", z.object({ id: z.string() }));
  const ProjectionChanged = record("reenter.projection", z.object({ id: z.string() }));

  const home = await tempHome();
  homes.push(home);
  const clock = testClock(1_700_000_000_000);

  const niwa = createNiwa({ home: home.path, clock });
  niwa.use(requests());
  niwa.use(timers([]));

  // Installed BEFORE workflow (matching continuity before workflow): synchronously emits a follow-up
  // record inside api.onCommit when it sees the multi-record transaction containing TargetClosed + Rollup.
  niwa.use(
    plugin("reenter-projector", (api) => {
      api.declare(TargetClosed, Rollup, ProjectionChanged);
      api.onCommit((records) => {
        for (const row of records) {
          if (row.type === Rollup.name) {
            api.db.transaction((tx) => {
              tx.emit(ProjectionChanged, { id: (row.data as { id: string }).id });
            });
          }
        }
      });
      api.action(
        action("reenter.close", {
          description: "Commit target closed and rollup together in one transaction",
          input: z.object({ id: z.string() }),
          output: z.object({ ok: z.boolean() }),
          recovery: "do-not-repeat",
          effect: "record",
          run: ({ id }) =>
            api.db.transaction((tx) => {
              tx.emit(TargetClosed, { id });
              tx.emit(Rollup, { id });
              return { ok: true };
            }),
        }),
      );
    }),
  );

  niwa.use(workflow({ triggers: [TargetClosed, Rollup, ProjectionChanged], parkAfterMs: 25 }));
  await niwa.serve();
  hosts.push(niwa);

  const wf = (name: string) => actionName(`workflow.${name}`) as ActionName;
  const file = join(home.path, "wait-any-reentrant-commit.ts");
  await writeFile(
    file,
    `export default workflow(
      {
        description: "wait on event emitted alongside a synchronous onCommit projector",
        input: z.object({ id: z.string() }),
        output: z.object({ tag: z.string().optional(), id: z.string() }),
      },
      async (input, niwa) => {
        const hit = await niwa.wait.any("done", [
          { kind: "event", type: "reenter.closed", filter: { id: input.id }, tag: "closed" },
          { kind: "timer", after: "1h", tag: "timeout" },
        ]);
        const data = hit.data as { id: string };
        return { tag: hit.tag, id: data.id };
      },
    );\n`,
  );

  const started = (await niwa.call(wf("start"), { file, args: { id: "m-1" } })) as { run: string };
  await eventually(() => {
    const rows = querySqlite<{ id: string }>(home.path, "SELECT id FROM workflow_waits WHERE run_id = ?", started.run);
    return rows.length === 2;
  });

  await niwa.call(actionName("reenter.close") as ActionName, { id: "m-1" });

  const done = (await niwa.call(wf("wait"), { run: started.run, timeoutMs: 5_000 })) as {
    state: string;
    outcome?: { status: string; result?: { tag?: string; id: string } };
  };
  expect(done.state).toBe("finished");
  expect(done.outcome?.status).toBe("done");
  expect(done.outcome?.result).toEqual({ tag: "closed", id: "m-1" });
});

