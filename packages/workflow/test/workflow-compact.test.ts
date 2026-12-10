import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { actionName, recordId, seq, timestamp } from "@niwa-labs/core";
import type { Actor, JournalQuery, JournalReader, RecordId, RecordTypeName, Seq, StoredRecord, Timestamp } from "@niwa-labs/core";
import { plugin } from "@niwa-labs/plugin";
import { createNiwa, requests, tempHome, timers } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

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
    return this.rows.filter((row) => {
      if (row.type !== q.type) return false;
      if (q.after !== undefined && row.seq <= q.after) return false;
      if (q.field === undefined) return true;
      let current: unknown = row.data;
      for (const part of q.field.split(".")) {
        if (current === null || typeof current !== "object") return false;
        current = (current as Record<string, unknown>)[part];
      }
      return current === q.equals;
    });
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

import {
  RunFinished,
  RunId,
  RunRequested,
  StepSettled,
  StepStarted,
  StatsFold,
  WorkflowId,
  WorkflowVersion,
  workflow,
  workflowCheck,
  workflowGet,
  workflowGuide,
  workflowInspect,
  workflowList,
  workflowRegister,
  workflowRuns,
  workflowStart,
} from "../src/index.ts";
import { inspectRun } from "../src/inspect.ts";
import { statusOf } from "../src/status.ts";

const homes: Array<{ cleanup(): Promise<void> }> = [];
const hosts: Host[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => {});
  for (const home of homes.splice(0)) await home.cleanup();
});

async function served(extraPlugins: ReturnType<typeof plugin>[] = []): Promise<{ host: Host; home: string }> {
  const home = await tempHome();
  homes.push(home);
  const host = createNiwa({ home: home.path });
  host.use(requests(), timers([]), ...extraPlugins, workflow({ harnesses: ["codex"] }));
  await host.serve();
  hosts.push(host);
  return { host, home: home.path };
}

async function scriptIn(home: string, name: string, lines: readonly string[]): Promise<string> {
  await mkdir(home, { recursive: true });
  const file = join(home, name);
  await writeFile(file, lines.join("\n"));
  return file;
}

describe("Packet 4 compact workflow contracts", () => {
  test("workflow.guide returns <=16 KiB overview, excludes internal actions, fixes action input type names, and chunks declarations", async () => {
    const { host, home } = await served();
    const overview = await host.call(workflowGuide, {});
    expect(overview.section).toBe("overview");
    expect(Buffer.byteLength(JSON.stringify(overview), "utf8")).toBeLessThanOrEqual(16_384);
    expect((overview.guideSections ?? []).length).toBeGreaterThanOrEqual(5);
    expect(overview.groups?.some((g) => g.prefix === "workflow.")).toBe(true);
    expect(overview.generatedFamilies?.some((f) => f.prefix === "session.start.")).toBe(true);
    expect(overview.nextStep).toContain("section=");

    // Paginate guide chapters.
    const ch1 = await host.call(workflowGuide, { section: "guide", limit: 2 });
    expect(ch1.chapters).toHaveLength(2);
    expect(ch1.hasMore).toBe(true);
    expect(ch1.nextCursor).toBeDefined();
    const ch2 = await host.call(workflowGuide, { section: "guide", limit: 2, cursor: ch1.nextCursor });
    expect(ch2.chapters).toHaveLength(2);
    expect(ch2.chapters?.[0]?.id).not.toBe(ch1.chapters?.[0]?.id);

    // Actions page excludes internal actions and generated families by default, and uses declared TS type names.
    const actionsPage = await host.call(workflowGuide, { section: "actions", prefix: "workflow.", limit: 40 });
    const names = (actionsPage.actions ?? []).map((a) => a.name);
    expect(names).toContain("workflow.start");
    expect(names).not.toContain("workflow.builtin.sync");
    expect(names).not.toContain("workflow.builtin.retire");
    for (const entry of actionsPage.actions ?? []) {
      expect(entry.input).toMatch(/^[A-Za-z0-9_]+Input$/);
      expect(entry.input).not.toContain("\n");
    }

    // Declarations omit duplicate NiwaActionTree expansion and support UTF-8 chunking.
    const decls = await host.call(workflowGuide, { names: ["workflow.start", "workflow.runs"] });
    expect(decls.section).toBe("declarations");
    expect(decls.declarations).toContain('"workflow.start": { input: WorkflowStartInput; output: WorkflowStartOutput }');
    expect(decls.declarations).toContain("type NiwaActionTree =");
    expect(decls.declarations).toContain("NiwaUnionToIntersection");

    const chunk1 = await host.call(workflowGuide, { names: ["workflow.start"], offsetBytes: 0, maxBytes: 1024 });
    expect(chunk1.chunk?.field).toBe("declarations");
    expect(chunk1.chunk?.offsetBytes).toBe(0);
    if (chunk1.chunk?.nextOffsetBytes !== undefined) {
      const chunk2 = await host.call(workflowGuide, {
        names: ["workflow.start"],
        offsetBytes: chunk1.chunk.nextOffsetBytes,
        maxBytes: 1024,
      });
      expect(chunk2.chunk?.offsetBytes).toBe(chunk1.chunk.nextOffsetBytes);
    }

    // Internal actions cannot be used in workflow scripts.
    const badInternal = await scriptIn(home, "internal-use.ts", [
      'export default workflow({ uses: ["workflow.builtin.sync"] }, async () => {});',
    ]);
    const checkInternal = await host.call(workflowCheck, { file: badInternal });
    expect(checkInternal.ok).toBe(false);
    expect(checkInternal.errors?.[0]?.message).toContain('uses "workflow.builtin.sync" names no action the caller may call');
  }, 30_000);

  test("workflow.list, workflow.get, and workflow.runs enforce compact defaults, server filters, and cursor pagination", async () => {
    const { host, home } = await served();
    const f1 = await scriptIn(home, "alpha.ts", [
      'export default workflow({ description: "Alpha flow", phases: [{ title: "Step A", detail: "verbose detail" }], output: z.string() }, async () => "a1");',
    ]);
    const f2 = await scriptIn(home, "beta.ts", [
      'export default workflow({ description: "Beta flow", output: z.string() }, async () => "b1");',
    ]);
    const reg1 = await host.call(workflowRegister, { file: f1 });
    await writeFile(
      f1,
      'export default workflow({ description: "Alpha flow", phases: [{ title: "Step A", detail: "verbose detail" }], output: z.string() }, async () => "a2");\n',
    );
    const reg1v2 = await host.call(workflowRegister, { file: f1, id: reg1.id });
    const reg2 = await host.call(workflowRegister, { file: f2 });
    expect(reg1.rechecked).toBeUndefined();

    // workflow.list compact summary & pagination
    const page1 = await host.call(workflowList, { limit: 1 });
    expect(page1.total).toBe(2);
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();
    const page2 = await host.call(workflowList, { limit: 1, cursor: page1.nextCursor });
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBeUndefined();
    expect(page2.nextCursor).toBeUndefined();

    const allSummary = await host.call(workflowList, { limit: 10 });
    const alphaItem = allSummary.items.find((i) => i.id === reg1.id);
    const betaItem = allSummary.items.find((i) => i.id === reg2.id);
    expect(alphaItem?.versionsCount).toBe(2);
    expect(alphaItem?.broken).toBeUndefined();
    expect(alphaItem?.installationsCount).toBeUndefined();
    expect(alphaItem?.phases).toBeUndefined();
    expect(betaItem?.versionsCount).toBeUndefined();

    // detail: "full" exposes phases without `detail` prose
    const allFull = await host.call(workflowList, { detail: "full", limit: 10 });
    const alphaFull = allFull.items.find((i) => i.id === reg1.id);
    expect(alphaFull?.phases).toEqual([{ title: "Step A" }]);

    // workflow.get default returns only latest accepted version + totalVersions, omitting duplicate description & contract
    const gotDefault = await host.call(workflowGet, { id: reg1.id });
    expect(gotDefault.totalVersions).toBe(2);
    expect(gotDefault.versions).toHaveLength(1);
    expect(gotDefault.versions[0]?.version).toBe(reg1v2.version);
    expect(gotDefault.versions[0]?.description).toBeUndefined();
    expect("contract" in (gotDefault.versions[0] ?? {})).toBe(false);
    expect(gotDefault.installations).toBeUndefined();

    // workflow.get with version, includeSchemas: false, and allVersions pagination
    const gotV1 = await host.call(workflowGet, { id: reg1.id, version: reg1.version, includeSchemas: false });
    expect(gotV1.versions).toHaveLength(1);
    expect(gotV1.versions[0]?.version).toBe(reg1.version);
    expect(gotV1.versions[0]?.output).toBeUndefined();

    const verPage1 = await host.call(workflowGet, { id: reg1.id, allVersions: true, limit: 1 });
    expect(verPage1.versions).toHaveLength(1);
    expect(verPage1.versions[0]?.version).toBe(reg1v2.version);
    expect(verPage1.hasMore).toBe(true);
    const verPage2 = await host.call(workflowGet, { id: reg1.id, allVersions: true, limit: 1, cursor: verPage1.nextCursor });
    expect(verPage2.versions).toHaveLength(1);
    expect(verPage2.versions[0]?.version).toBe(reg1.version);
    expect(verPage2.hasMore).toBeUndefined();

    // Start runs and test workflow.runs filters, newest-first ordering, no `runs[]`, and cursor pagination.
    const r1 = await host.call(workflowStart, { id: reg1.id, directory: "/tmp/proj-a", wait: true });
    const r2 = await host.call(workflowStart, { id: reg2.id, directory: "/tmp/proj-b", wait: true });
    const r3 = await host.call(workflowStart, { id: reg1.id, directory: "/tmp/proj-a", wait: true });

    const runsAll = await host.call(workflowRuns, {});
    expect("runs" in runsAll).toBe(false);
    expect(runsAll.total).toBe(3);
    expect(runsAll.entries.map((e) => e.run)).toEqual([r3.run, r2.run, r1.run]);
    expect(runsAll.entries[0]?.boxed).toBeUndefined();
    expect(runsAll.entries[0]?.requests).toBeUndefined();
    // Phase progress omits `detail`.
    expect(runsAll.entries[0]?.phases).toEqual([{ title: "Step A", state: "ahead" }]);

    const byWorkflow = await host.call(workflowRuns, { workflow: reg1.id });
    expect(byWorkflow.entries.map((e) => e.run)).toEqual([r3.run, r1.run]);
    const byDir = await host.call(workflowRuns, { directory: "/tmp/proj-b" });
    expect(byDir.entries.map((e) => e.run)).toEqual([r2.run]);

    const rp1 = await host.call(workflowRuns, { limit: 2 });
    expect(rp1.entries.map((e) => e.run)).toEqual([r3.run, r2.run]);
    expect(rp1.hasMore).toBe(true);
    const rp2 = await host.call(workflowRuns, { limit: 2, cursor: rp1.nextCursor });
    expect(rp2.entries.map((e) => e.run)).toEqual([r1.run]);
    expect(rp2.hasMore).toBeUndefined();

    // Handcrafted flow.<id> description template and plugin summary.
    const described = (await host.call(actionName("niwa.describe"), {
      names: [`flow.${reg1.id}`],
      includeGenerated: true,
    })) as { actions?: Array<{ name: string; description: string }> };
    expect(described.actions?.[0]?.description).toBe(`Run workflow ${reg1.id} to completion: Alpha flow.`);
    const describedSummary = (await host.call(actionName("niwa.describe"), {})) as {
      plugins?: Array<{ name: string; summary?: string }>;
    };
    expect(describedSummary.plugins?.find((p) => p.name === "workflow")?.summary).toBe(
      "Run, inspect, check, and manage durable workflows",
    );
  }, 30_000);

  test("workflow.inspect previews long prompts with explicit read pointers and supports chunked field reads", () => {
    const journal = new MemoryJournal();
    const run = RunId.parse("run-0000cafe");
    const actor: Actor = { kind: "plugin", plugin: "workflow" };
    const t0 = 1_700_000_000_000;
    const hugePrompt = "A".repeat(400) + "TAIL_MARKER";
    const hugeArgs = { payload: "B".repeat(500) };

    journal.append(
      { id: recordId("p-req"), type: RunRequested.name, data: { run, file: "/tmp/p.ts", args: hugeArgs }, actor },
      timestamp(t0),
    );
    journal.append(
      {
        id: recordId("p-step-1"),
        type: StepStarted.name,
        data: {
          run,
          key: "label:ask",
          attempt: 1,
          action: "session.start.codex",
          input: { prompt: hugePrompt },
          inputHash: "h1",
          operationId: "op-1",
        },
        actor,
      },
      timestamp(t0 + 10),
    );
    journal.append(
      {
        id: recordId("p-step-1-end"),
        type: StepSettled.name,
        data: { run, key: "label:ask", attempt: 1, settledSeq: 1, outcome: { status: "completed", value: { answer: "done" } } },
        actor,
      },
      timestamp(t0 + 20),
    );
    journal.append(
      { id: recordId("p-fin"), type: RunFinished.name, data: { run, outcome: { status: "done", result: { ok: true } } }, actor },
      timestamp(t0 + 30),
    );

    const overview = inspectRun(journal, run)!;
    expect(overview.status).toBeDefined();
    expect("run" in (overview.status ?? {})).toBe(false);
    expect("phases" in (overview.status ?? {})).toBe(false);
    expect("currentPhases" in (overview.status ?? {})).toBe(false);
    // Origin args previewed by default.
    expect(overview.origin?.args).toBeUndefined();
    expect(overview.origin?.argsTruncated).toBe(true);
    // Long step prompt previewed with explicit read pointer.
    const step = overview.steps?.[0]!;
    expect(step.promptTruncated).toBe(true);
    expect(step.promptTotalChars).toBe(hugePrompt.length);
    expect(step.prompt?.endsWith("…")).toBe(true);
    expect(step.readHint).toContain("includePrompt: true");

    // Full prompt via exact step lookup.
    const fullStep = inspectRun(journal, run, undefined, { step: step.id, includePrompt: true })!;
    expect(fullStep.step?.prompt).toBe(hugePrompt);
    expect(fullStep.step?.promptTruncated).toBeUndefined();

    // Chunked UTF-8 field read of prompt.
    const chunk = inspectRun(journal, run, undefined, { step: step.id, field: "prompt", offsetBytes: 0, maxBytes: 1024 })!;
    expect(chunk.chunk?.field).toBe("prompt");
    expect(chunk.chunk?.text).toBe(hugePrompt);
    expect(chunk.chunk?.nextOffsetBytes).toBeUndefined();

    // Full origin args via includeArgs: true.
    const withArgs = inspectRun(journal, run, undefined, { section: "origin", includeArgs: true })!;
    expect(withArgs.origin?.args).toEqual(hugeArgs);
  });

  test("workflow.inspect overview nextCursor can be drained via section='steps'", () => {
    const journal = new MemoryJournal();
    const run = RunId.parse("run-0000beef");
    const actor: Actor = { kind: "plugin", plugin: "workflow" };
    const t0 = 1_700_000_000_000;
    journal.append(
      { id: recordId("s-req"), type: RunRequested.name, data: { run, file: "/tmp/steps.ts", args: {} }, actor },
      timestamp(t0),
    );
    for (let i = 1; i <= 5; i += 1) {
      journal.append(
        {
          id: recordId(`s-step-${i}`),
          type: StepStarted.name,
          data: {
            run,
            key: `label:s${i}`,
            attempt: 1,
            action: "niwa.now",
            input: {},
            inputHash: `h-${i}`,
            operationId: `op-${i}`,
          },
          actor,
        },
        timestamp(t0 + i * 10),
      );
      journal.append(
        {
          id: recordId(`s-step-${i}-end`),
          type: StepSettled.name,
          data: { run, key: `label:s${i}`, attempt: 1, settledSeq: i, outcome: { status: "completed", value: i } },
          actor,
        },
        timestamp(t0 + i * 10 + 5),
      );
    }

    const page1 = inspectRun(journal, run, undefined, { limit: 2 })!;
    expect(page1.steps?.map((s) => s.label)).toEqual(["s1", "s2"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeDefined();

    const page2 = inspectRun(journal, run, undefined, { section: "steps", limit: 2, cursor: page1.nextCursor })!;
    expect(page2.steps?.map((s) => s.label)).toEqual(["s3", "s4"]);
    expect(page2.hasMore).toBe(true);
    expect(page2.nextCursor).toBeDefined();

    const page3 = inspectRun(journal, run, undefined, { section: "steps", limit: 2, cursor: page2.nextCursor })!;
    expect(page3.steps?.map((s) => s.label)).toEqual(["s5"]);
    expect(page3.hasMore).toBeUndefined();
    expect(page3.nextCursor).toBeUndefined();
  });

  test("workflow.stats omits zero counters and caveats by default and paginates sections", () => {
    const journal = new MemoryJournal();
    const wf = WorkflowId.parse("wf-0000cafe");
    const v1 = WorkflowVersion.parse("a".repeat(64));
    const v2 = WorkflowVersion.parse("b".repeat(64));
    const actor: Actor = { kind: "plugin", plugin: "workflow" };
    const t0 = 1_700_000_000_000;

    for (const [idx, version] of [v1, v2].entries()) {
      const run = RunId.parse(`run-0000000${idx + 1}`);
      journal.append(
        { id: recordId(`s-req-${idx}`), type: RunRequested.name, data: { run, file: "/tmp/s.ts", args: {}, workflow: wf, version }, actor },
        timestamp(t0 + idx * 1000),
      );
      journal.append(
        { id: recordId(`s-fin-${idx}`), type: RunFinished.name, data: { run, outcome: { status: "done", result: null } }, actor },
        timestamp(t0 + idx * 1000 + 500),
      );
    }

    const fold = new StatsFold();
    fold.catchUp(journal);
    const out = fold.answer({ id: wf });
    expect(out.scope).toBe("workflow");
    expect(out.caveats).toBeUndefined();
    expect(out.total.outcomes).toEqual({ done: 2 });
    expect("failed" in out.total.outcomes).toBe(false);
    expect(out.total.failures).toBeUndefined();
    expect(out.total.agentCalls).toBeUndefined();
    expect(out.versions).toHaveLength(2);

    const withCaveats = fold.answer({ id: wf, includeCaveats: true, limit: 1 });
    expect((withCaveats.caveats ?? []).length).toBeGreaterThan(0);
    expect(withCaveats.versions).toHaveLength(1);
    expect(withCaveats.hasMore).toBe(true);
    const nextPage = fold.answer({ id: wf, limit: 1, cursor: withCaveats.nextCursor });
    expect(nextPage.versions).toHaveLength(1);
    expect(nextPage.hasMore).toBeUndefined();
  });

  test("workflow.start wait supports includeResult=false and oversized result preview with readHint", async () => {
    const { host, home } = await served();
    const big = await scriptIn(home, "big.ts", [
      'export default workflow({ output: z.string() }, async () => "X".repeat(20_000));',
    ]);
    const waited = await host.call(workflowStart, { file: big, wait: true, timeoutMs: 20_000 });
    expect(waited.state).toBe("finished");
    expect(waited.outcome?.status).toBe("done");
    if (waited.outcome?.status === "done") {
      expect(waited.outcome.truncated).toBe(true);
      expect(waited.outcome.result).toBeUndefined();
      expect(waited.outcome.totalBytes).toBeGreaterThan(16_384);
      expect(waited.outcome.readHint).toContain('field: "result"');
    }
    // Chunk-read full result via workflow.inspect({ run, field: "result" }).
    const c1 = await host.call(workflowInspect, { run: waited.run, field: "result", offsetBytes: 0, maxBytes: 16_384 });
    expect(c1.chunk?.nextOffsetBytes).toBeDefined();
    const c2 = await host.call(workflowInspect, {
      run: waited.run,
      field: "result",
      offsetBytes: c1.chunk!.nextOffsetBytes!,
      maxBytes: 16_384,
    });
    expect(c2.chunk?.nextOffsetBytes).toBeUndefined();
    expect(JSON.parse((c1.chunk?.text ?? "") + (c2.chunk?.text ?? ""))).toBe("X".repeat(20_000));
  }, 30_000);

  test("statusOf includes phasesTotal and phasesReadHint when declared phases exceed compact limit", () => {
    const journal = new MemoryJournal();
    const run = RunId.parse("run-aaaaaa");
    const phases = Array.from({ length: 12 }, (_, idx) => ({ title: `Phase ${String(idx + 1)}` }));
    journal.append(
      { id: recordId("r-req"), type: RunRequested.name, data: { run, file: "/tmp/p.ts", args: {}, phases }, actor: { kind: "host" } },
      timestamp(1_700_000_000_000),
    );
    const st = statusOf(journal, run);
    expect(st.phases).toHaveLength(10);
    expect(st.phasesTruncated).toBe(true);
    expect(st.phasesTotal).toBe(12);
    expect(st.phasesReadHint).toBe(`workflow.inspect({ run: "${run}", section: "phases" })`);
  });
});
