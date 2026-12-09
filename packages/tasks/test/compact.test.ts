// Compact task contracts: newest-first filtered listing, summary task.get, compact finish/fail
// receipts, chunked task.result, task.assigned pagination, and internal action metadata.

import { afterEach, expect, test } from "bun:test";

import { owner } from "@niwa-labs/core";
import { connectAsOwner, createNiwa, messages, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  taskAssigned,
  taskCreate,
  taskFail,
  taskFinish,
  taskGet,
  taskList,
  taskResult,
  tasks,
} from "../src/index.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

test("tasks plugin summary and internal metadata match contract", async () => {
  expect(tasks().summary).toBe("Tracked tasks, progress reports, and typed outcomes");
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(messages(), tasks());
  await host.serve();
  hosts.push(host);

  const described = await host.describe();
  const internalEnd = described.actions.find((a) => a.name === "task.internal.end");
  expect(internalEnd?.internal).toBe(true);
});

test("task.list, task.assigned, task.get, task.finish/fail, and task.result enforce compact contracts", async () => {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(messages(), tasks());
  await host.serve();
  hosts.push(host);

  const client = await connectAsOwner(home.path);
  try {
    const schema = {
      type: "object",
      properties: { ok: { type: "boolean" }, count: { type: "number" } },
      required: ["ok", "count"],
    };
    const bob = { kind: "agent" as const, id: "bob" };
    const t1 = (
      await client.call(taskCreate, {
        kind: "review",
        description: "Check release notes",
        text: "Check release notes",
        askedBy: owner,
        responsible: owner,
        reportTo: owner,
        result: schema,
      })
    ).id;
    const t2 = (
      await client.call(taskCreate, {
        kind: "build",
        description: "Compile bundle",
        text: "Compile bundle with strict mode",
        askedBy: owner,
        responsible: bob,
        reportTo: bob,
      })
    ).id;
    const t3 = (
      await client.call(taskCreate, {
        kind: "review",
        description: "Audit lockfile",
        text: "Audit lockfile",
        askedBy: owner,
        responsible: owner,
        reportTo: owner,
      })
    ).id;

    // Open task.get omits duplicate text/reportTo, keeps result schema while open
    const openSummary = await client.call(taskGet, { id: t1 });
    expect(openSummary.text).toBeUndefined();
    expect(openSummary.reportTo).toBeUndefined();
    expect(openSummary.result).toEqual(schema);

    const openFull = await client.call(taskGet, { id: t1, detail: "full" });
    expect(openFull.text).toBe("Check release notes");
    expect(openFull.reportTo).toEqual(owner);

    // Distinct text and reportTo are kept in summary
    const distinct = await client.call(taskGet, { id: t2 });
    expect(distinct.text).toBe("Compile bundle with strict mode");
    expect(distinct.reportTo).toEqual(bob);

    // task.assigned pagination + task filter
    const assigned1 = await client.call(taskAssigned, { limit: 1 });
    expect(assigned1.tasks.map((t) => t.task)).toEqual([t3]);
    expect(assigned1.hasMore).toBe(true);
    const assigned2 = await client.call(taskAssigned, { limit: 1, cursor: assigned1.nextCursor });
    expect(assigned2.tasks.map((t) => t.task)).toEqual([t1]);
    expect(assigned2.hasMore).toBeUndefined();
    const assignedFiltered = await client.call(taskAssigned, { task: t1 });
    expect(assignedFiltered.tasks.map((t) => t.task)).toEqual([t1]);

    // task.finish returns compact receipt without echoing result by default
    const fin = await client.call(taskFinish, { task: t1, result: { ok: false, count: 0 } });
    expect(fin).toEqual({ task: t1, status: "done" });
    expect("outcome" in fin).toBe(false);

    // task.result preserves false/0 values and supports chunked field reads
    expect(await client.call(taskResult, { task: t1 })).toEqual({
      task: t1,
      outcome: { status: "result", result: { ok: false, count: 0 } },
    });

    // After done, task.get omits result schema unless includeSchema: true or detail: "full"
    const doneSummary = await client.call(taskGet, { id: t1 });
    expect(doneSummary.status).toBe("done");
    expect(doneSummary.result).toBeUndefined();
    const doneWithSchema = await client.call(taskGet, { id: t1, includeSchema: true });
    expect(doneWithSchema.result).toEqual(schema);

    // task.fail with includeResult: true echoes outcome
    const failed = await client.call(taskFail, { task: t3, reason: "bad hash", includeResult: true });
    expect(failed).toEqual({
      task: t3,
      status: "failed",
      outcome: { status: "failure", reason: "bad hash" },
    });

    // task.list defaults to status: "open" (newest first)
    const defaultOpen = await client.call(taskList, {});
    expect(defaultOpen.items.map((i) => i.id)).toEqual([t2]);

    // allStatuses + filters + cursor pagination
    const allPage1 = await client.call(taskList, { allStatuses: true, limit: 2 });
    expect(allPage1.items.map((i) => i.id)).toEqual([t3, t2]);
    expect(allPage1.hasMore).toBe(true);
    const allPage2 = await client.call(taskList, { allStatuses: true, limit: 2, cursor: allPage1.nextCursor });
    expect(allPage2.items.map((i) => i.id)).toEqual([t1]);
    expect(allPage2.hasMore).toBeUndefined();

    // Server-side filters
    const byKind = await client.call(taskList, { allStatuses: true, kind: "review", responsible: owner });
    expect(byKind.items.map((i) => i.id)).toEqual([t3, t1]);
    await expect(client.call(taskList, { status: "open", allStatuses: true })).rejects.toThrow(/allStatuses/);

    // Large result chunking via task.result({ field: "result" })
    const bigTask = (
      await client.call(taskCreate, {
        kind: "big",
        description: "Big payload",
        text: "Big payload",
        askedBy: owner,
        responsible: owner,
        reportTo: owner,
      })
    ).id;
    const bigPayload = { data: "z".repeat(4000) };
    await client.call(taskFinish, { task: bigTask, result: bigPayload });
    let assembled = "";
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const res: { chunk?: { text: string; nextOffsetBytes?: number } } = await client.call(taskResult, {
        task: bigTask,
        field: "result",
        offsetBytes: offset,
        maxBytes: 1024,
      });
      expect(res.chunk).toBeDefined();
      assembled += res.chunk!.text;
      offset = res.chunk!.nextOffsetBytes;
    }
    expect(JSON.parse(assembled)).toEqual(bigPayload);
  } finally {
    await client.close();
  }
});
