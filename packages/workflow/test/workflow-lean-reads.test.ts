import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { recordId, seq, timestamp } from "@niwa-labs/core";
import type { Actor, JournalQuery, JournalReader, RecordId, RecordTypeName, Seq, StoredRecord, Timestamp } from "@niwa-labs/core";
import { createNiwa, requests, tempHome, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import {
  CHECK_SCHEMAS_HINT,
  CheckReportCache,
  paginateCheckReport,
  type CheckReport,
} from "../src/check.ts";
import { catalogueWith } from "../src/catalogue.ts";
import {
  RunFinished,
  RunId,
  RunPaused,
  RunRequested,
  WorkflowId,
  workflow,
  workflowCheck,
  workflowGuide,
} from "../src/index.ts";
import { RunStore } from "../src/run-store.ts";

class MemoryJournal implements JournalReader {
  private readonly rows: StoredRecord[] = [];

  append(input: { id: RecordId; type: RecordTypeName; data: unknown; actor: Actor }, at: Timestamp): StoredRecord {
    const row: StoredRecord = {
      seq: seq(this.rows.length + 1),
      id: input.id,
      stream: "default" as StoredRecord["stream"],
      type: input.type,
      schema: 1,
      root: input.id,
      cause: null,
      data: input.data,
      actor: input.actor,
      at,
    };
    this.rows.push(row);
    return row;
  }

  get(id: RecordId): StoredRecord | undefined {
    return this.rows.find((row) => row.id === id);
  }

  since(from: Seq, types?: RecordTypeName[], limit?: number): StoredRecord[] {
    const filtered = this.rows.filter(
      (row) => row.seq > from && (types === undefined || types.includes(row.type)),
    );
    return limit === undefined ? filtered : filtered.slice(0, limit);
  }

  find(q: JournalQuery): StoredRecord[] {
    return this.rows.filter((row) => row.type === q.type && (q.after === undefined || row.seq > q.after));
  }

  query(): StoredRecord[] {
    return [];
  }

  tail(): StoredRecord[] {
    return [];
  }

  last(): Seq {
    return seq(this.rows.length);
  }
}

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

async function served(): Promise<{ host: Host; home: string }> {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(requests(), timers([]), workflow({ harnesses: ["codex"] }));
  await host.serve();
  hosts.push(host);
  return { host, home: home.path };
}

describe("Lean workflow read defaults and indexed pagination", () => {
  test("paginateCheckReport defaults includeSchemas to false with explicit schemasHint and paginates deterministically", () => {
    const report: CheckReport = {
      file: "/tmp/example.ts",
      ok: false,
      note: "described, the script was not run",
      description: "Example workflow",
      input: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] },
      output: { type: "object", properties: { ok: { type: "boolean" } } },
      emits: [{ record: "done", type: "wf.ex.done", schema: { type: "object", properties: { n: { type: "integer" } } } }],
      errors: Array.from({ length: 15 }, (_, i) => ({
        file: "/tmp/example.ts",
        line: i + 1,
        column: 1,
        code: "TS2322",
        message: `Error ${String(i + 1)}`,
      })),
    };

    const page1 = paginateCheckReport(report, { limit: 6 });
    expect(page1.input).toBeUndefined();
    expect(page1.output).toBeUndefined();
    expect(page1.emits).toBeUndefined();
    expect(page1.emitsTotal).toBe(1);
    expect(page1.schemasHint).toBe(CHECK_SCHEMAS_HINT);
    expect(page1.errors).toHaveLength(6);
    expect(page1.errorsTotal).toBe(15);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = paginateCheckReport(report, { limit: 6, cursor: page1.nextCursor });
    expect(page2.errors?.map((e) => e.line)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(page2.hasMore).toBe(true);

    const page3 = paginateCheckReport(report, { limit: 6, cursor: page2.nextCursor });
    expect(page3.errors?.map((e) => e.line)).toEqual([13, 14, 15]);
    expect(page3.hasMore).toBeUndefined();
    expect(page3.nextCursor).toBeUndefined();

    const withSchemas = paginateCheckReport(report, { includeSchemas: true, limit: 6 });
    expect(withSchemas.input).toEqual(report.input);
    expect(withSchemas.output).toEqual(report.output);
    expect(withSchemas.emits).toEqual(report.emits);
    expect(withSchemas.schemasHint).toBeUndefined();

    // LRU CheckReportCache keeps hot keys and evicts oldest beyond limit.
    const cache = new CheckReportCache(2);
    cache.set("k1", report);
    cache.set("k2", report);
    expect(cache.get("k1")).toBe(report); // touches k1 -> k2 becomes oldest
    cache.set("k3", report);
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k1")).toBe(report);
    expect(cache.get("k3")).toBe(report);
  });

  test("workflow.check caches report across pagination and defaults includeSchemas=false end-to-end", async () => {
    const { host, home } = await served();
    await mkdir(home, { recursive: true });
    const file = join(home, "many-errors.ts");
    const badLines = Array.from({ length: 14 }, (_, i) => `  const v${String(i)}: number = "bad-${String(i)}";`);
    await writeFile(
      file,
      [
        "export default workflow({",
        '  description: "Many errors",',
        "  input: z.object({ a: z.string() }),",
        "  output: z.object({ b: z.number() }),",
        "}, async () => {",
        ...badLines,
        "  return { b: 1 };",
        "});",
      ].join("\n"),
    );

    const p1 = await host.call(workflowCheck, { file, limit: 5 });
    expect(p1.ok).toBe(false);
    expect(p1.input).toBeUndefined();
    expect(p1.output).toBeUndefined();
    expect(p1.schemasHint).toBe(CHECK_SCHEMAS_HINT);
    expect(p1.errors).toHaveLength(5);
    expect(p1.errorsTotal).toBeGreaterThanOrEqual(14);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextCursor).toBeDefined();

    // Page 2 hits CheckReportCache cleanly and returns next disjoint errors.
    const p2 = await host.call(workflowCheck, { file, limit: 5, cursor: p1.nextCursor });
    expect(p2.errors).toHaveLength(5);
    expect(p2.errors?.[0]?.line).not.toBe(p1.errors?.[0]?.line);

    // Follow-up includeSchemas: true reuses cached report and exposes full schemas.
    const withSchemas = await host.call(workflowCheck, { file, includeSchemas: true, limit: 5 });
    expect(withSchemas.input).toMatchObject({ type: "object", properties: { a: { type: "string" } } });
    expect(withSchemas.output).toMatchObject({ type: "object", properties: { b: { type: "number" } } });
    expect(withSchemas.schemasHint).toBeUndefined();
  }, 30_000);

  test("workflow.guide overview and guide sections stay lean without loading action input/output schemas", async () => {
    const { host } = await served();

    const overview = await host.call(workflowGuide, {});
    expect(overview.section).toBe("overview");
    expect(overview.groups?.some((g) => g.prefix === "workflow.")).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(overview), "utf8")).toBeLessThan(4_096);

    const guide = await host.call(workflowGuide, { section: "guide", limit: 2 });
    expect(guide.section).toBe("guide");
    expect(guide.chapters).toHaveLength(2);
    expect(guide.hasMore).toBe(true);

    // Directly verify catalogueWith honours schemas="none" + includeBlocks=false without touching harness.list.
    const seenCalls: Array<{ action: string; input: unknown }> = [];
    const leanCat = await catalogueWith(
      async (target, input) => {
        const name = typeof target === "string" ? target : String(target.name);
        seenCalls.push({ action: name, input });
        return {
          actions: [
            { name: "task.create", description: "Create task", recovery: "repeat", effect: "record" },
            { name: "harness.list", description: "List harnesses", recovery: "repeat", effect: "read" },
          ],
          digest: "d1",
        } as never;
      },
      "unlimited",
      { schemas: "none", includeBlocks: false },
    );
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]?.action).toBe("niwa.describe");
    expect(seenCalls[0]?.input).toMatchObject({ schemas: "none" });
    expect(leanCat.blocks.size).toBe(0);
    expect(leanCat.digest).toBe("d1");
  }, 30_000);

  test("RunStore.queryRuns provides newest-first indexed pagination across state, workflow, directory, and since filters", () => {
    const journal = new MemoryJournal();
    const store = new RunStore();
    const actor: Actor = { kind: "host" };
    const wfA = WorkflowId.parse("wf-aaaa1111");
    const wfB = WorkflowId.parse("wf-bbbb2222");
    const t0 = 1_700_000_000_000;

    // Insert runs including equal timestamps and out-of-order timestamps to test tie-breaking & binary insertion.
    const specs: Array<{ id: string; at: number; wf: typeof wfA; dir: string; final?: "done" | "paused" }> = [
      { id: "run-00000001", at: t0 + 100, wf: wfA, dir: "/proj/a", final: "done" },
      { id: "run-00000002", at: t0 + 200, wf: wfB, dir: "/proj/b", final: "paused" },
      { id: "run-00000003", at: t0 + 200, wf: wfA, dir: "/proj/a" }, // same timestamp as run-2; run-3 > run-2
      { id: "run-00000004", at: t0 + 50, wf: wfA, dir: "/proj/b", final: "done" }, // out-of-order earlier ts
      { id: "run-00000005", at: t0 + 300, wf: wfB, dir: "/proj/a" },
    ];

    for (const spec of specs) {
      const run = RunId.parse(spec.id);
      journal.append(
        {
          id: recordId(`req-${spec.id}`),
          type: RunRequested.name,
          data: { run, file: "/tmp/w.ts", args: {}, workflow: spec.wf, directory: spec.dir },
          actor,
        },
        timestamp(spec.at),
      );
      if (spec.final === "done") {
        journal.append(
          {
            id: recordId(`fin-${spec.id}`),
            type: RunFinished.name,
            data: { run, outcome: { status: "done", result: null } },
            actor,
          },
          timestamp(spec.at + 10),
        );
      } else if (spec.final === "paused") {
        journal.append(
          {
            id: recordId(`pause-${spec.id}`),
            type: RunPaused.name,
            data: { run, reason: "step failed", attempt: 1 },
            actor,
          },
          timestamp(spec.at + 10),
        );
      }
    }

    store.catchUp(journal);

    // Full newest-first order with cursor pagination (limit 2).
    const all1 = store.queryRuns({ limit: 2 });
    expect(all1.total).toBe(5);
    expect(all1.hasMore).toBe(true);
    expect(all1.runs.map((r) => String(r.run))).toEqual(["run-00000005", "run-00000003"]);

    const last1 = all1.runs.at(-1)!;
    const all2 = store.queryRuns({ limit: 2, after: [last1.requestedAt, last1.run] });
    expect(all2.total).toBe(5);
    expect(all2.hasMore).toBe(true);
    expect(all2.runs.map((r) => String(r.run))).toEqual(["run-00000002", "run-00000001"]);

    const last2 = all2.runs.at(-1)!;
    const all3 = store.queryRuns({ limit: 2, after: [last2.requestedAt, last2.run] });
    expect(all3.total).toBe(5);
    expect(all3.hasMore).toBe(false);
    expect(all3.runs.map((r) => String(r.run))).toEqual(["run-00000004"]);

    // State secondary indexes (active vs finished).
    expect(store.queryRuns({ state: "running", limit: 10 }).runs.map((r) => String(r.run))).toEqual([
      "run-00000005",
      "run-00000003",
    ]);
    expect(store.queryRuns({ state: "paused", limit: 10 }).runs.map((r) => String(r.run))).toEqual([
      "run-00000002",
    ]);
    expect(store.queryRuns({ state: "finished", limit: 10 }).runs.map((r) => String(r.run))).toEqual([
      "run-00000001",
      "run-00000004",
    ]);

    // Workflow, directory, and early-stopping `since` filter.
    expect(store.queryRuns({ workflow: wfA, limit: 10 }).runs.map((r) => String(r.run))).toEqual([
      "run-00000003",
      "run-00000001",
      "run-00000004",
    ]);
    expect(store.queryRuns({ directory: "/proj/a", since: t0 + 200, limit: 10 }).runs.map((r) => String(r.run))).toEqual([
      "run-00000005",
      "run-00000003",
    ]);
  });
});
