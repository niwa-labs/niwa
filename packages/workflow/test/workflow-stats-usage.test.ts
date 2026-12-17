import { describe, expect, test } from "bun:test";

import { recordId, seq, timestamp } from "@niwa-labs/core";
import type { Actor, JournalQuery, JournalReader, RecordId, RecordTypeName, Seq, StoredRecord, Timestamp } from "@niwa-labs/core";
import { modelName } from "@niwa-labs/harness";
import { SessionModel, SessionStarted, SessionTransferred, SessionTurnEnded } from "@niwa-labs/sessions/records";

import { inspectRun } from "../src/inspect.ts";
import { RunFinished, RunId, RunRequested, RunStarted, StepSettled, StepStarted, WorkflowId, WorkflowVersion } from "../src/records.ts";
import { StatsFold } from "../src/stats.ts";
import { formatCostUsd, formatTokens, formatUsageCompact, formatUsageDetail } from "../src/ui/usage.ts";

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
      const value = fieldOf(row.data, q.field);
      return value === q.equals;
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

function fieldOf(data: unknown, path: string): unknown {
  let current: unknown = data;
  for (const part of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

describe("workflow.stats and workflow.inspect TurnUsage aggregation", () => {
  test("aggregates per-run, overall, and per-harness/model usage across turn and cumulative scopes", () => {
    const journal = new MemoryJournal();
    const wf = WorkflowId.parse("wf-a1b2c3d4");
    const v1 = WorkflowVersion.parse("a".repeat(64));
    const run1 = RunId.parse("run-00000001");
    const run2 = RunId.parse("run-00000002");
    const actor1: Actor = { kind: "plugin", plugin: "workflow" };
    const actor2: Actor = { kind: "plugin", plugin: "workflow" };
    const t0 = 1_700_000_000_000;

    // Run 1: two per-turn usage reports on claude via ask() + SessionStarted
    journal.append(
      { id: recordId("r1-req"), type: RunRequested.name, data: { run: run1, workflow: wf, version: v1, file: "/tmp/wf.ts", args: {} }, actor: actor1 },
      timestamp(t0),
    );
    journal.append(
      { id: recordId("r1-start"), type: RunStarted.name, data: { run: run1, file: "/tmp/wf.ts", args: {} }, actor: actor1 },
      timestamp(t0 + 10),
    );
    journal.append(
      {
        id: recordId("r1-s1"),
        type: StepStarted.name,
        data: {
          run: run1,
          key: "ask#1",
          attempt: 1,
          action: "session.start.claude",
          input: { harness: "claude", prompt: "hi" },
          inputHash: "h1",
          operationId: "op-1",
          effect: "write",
          recovery: "do-not-repeat",
        },
        actor: actor1,
      },
      timestamp(t0 + 20),
    );
    journal.append(
      { id: recordId("r1-ss"), type: SessionStarted.name, data: { session: "claude s1", id: "s-000001", run: run1 }, actor: actor1 },
      timestamp(t0 + 30),
    );
    journal.append(
      { id: recordId("r1-m1"), type: SessionModel.name, data: { session: "claude s1", model: modelName("claude-sonnet-4-6") }, actor: actor1 },
      timestamp(t0 + 40),
    );
    journal.append(
      {
        id: recordId("r1-te1"),
        type: SessionTurnEnded.name,
        data: {
          session: "claude s1",
          turn: 1,
          how: "completed",
          usage: { input: 1000, output: 200, cachedRead: 400, cachedWrite: 100, thought: 50, total: 1750, costUsd: 0.012, scope: "turn" },
        },
        actor: actor1,
      },
      timestamp(t0 + 50),
    );
    journal.append(
      {
        id: recordId("r1-te2"),
        type: SessionTurnEnded.name,
        data: {
          session: "claude s1",
          turn: 2,
          how: "completed",
          usage: { input: 500, output: 100, cachedRead: 200, costUsd: 0.008 },
        },
        actor: actor1,
      },
      timestamp(t0 + 60),
    );
    journal.append(
      {
        id: recordId("r1-o1"),
        type: StepSettled.name,
        data: {
          run: run1,
          key: "ask#1",
          attempt: 1,
          settledSeq: 1,
          outcome: { status: "completed", value: "ok" },
          resource: { kind: "session", id: "s-000001", ref: "claude s1" },
        },
        actor: actor1,
      },
      timestamp(t0 + 70),
    );
    journal.append(
      { id: recordId("r1-fin"), type: RunFinished.name, data: { run: run1, outcome: { status: "done", result: "ok" } }, actor: actor1 },
      timestamp(t0 + 80),
    );

    // Run 2: cumulative usage on a direct session.start session (no ask() wrapper) on codex
    journal.append(
      { id: recordId("r2-req"), type: RunRequested.name, data: { run: run2, workflow: wf, version: v1, file: "/tmp/wf.ts", args: {} }, actor: actor2 },
      timestamp(t0 + 100),
    );
    journal.append(
      { id: recordId("r2-start"), type: RunStarted.name, data: { run: run2, file: "/tmp/wf.ts", args: {} }, actor: actor2 },
      timestamp(t0 + 110),
    );
    journal.append(
      { id: recordId("r2-ss"), type: SessionStarted.name, data: { session: "codex s2", id: "s-000002", run: run2 }, actor: actor2 },
      timestamp(t0 + 120),
    );
    journal.append(
      {
        id: recordId("r2-te1"),
        type: SessionTurnEnded.name,
        data: {
          session: "codex s2",
          turn: 1,
          how: "completed",
          usage: { input: 300, output: 100, costUsd: 0.01, model: modelName("gpt-5.4"), scope: "cumulative" },
        },
        actor: actor2,
      },
      timestamp(t0 + 130),
    );
    journal.append(
      {
        id: recordId("r2-te2"),
        type: SessionTurnEnded.name,
        data: {
          session: "codex s2",
          turn: 2,
          how: "completed",
          usage: { input: 700, output: 250, costUsd: 0.025, model: modelName("gpt-5.4"), scope: "cumulative" },
        },
        actor: actor2,
      },
      timestamp(t0 + 140),
    );
    journal.append(
      { id: recordId("r2-fin"), type: RunFinished.name, data: { run: run2, outcome: { status: "done", result: "ok" } }, actor: actor2 },
      timestamp(t0 + 150),
    );

    const fold = new StatsFold();
    fold.catchUp(journal);
    const out = fold.answer({ id: wf });
    expect(out.scope).toBe("workflow");
    expect(out.caveats).toBeUndefined();
    expect(out.versions).toBeUndefined();
    expect(out.version).toBe(v1);

    expect(out.total.usage).toEqual({
      turns: 4,
      input: 2200,
      output: 550,
      cachedRead: 600,
      cachedWrite: 100,
      thought: 50,
      total: 3500,
      costUsd: 0.045,
    });
    const usagePage = fold.answer({ id: wf, section: "runUsage" });
    expect(usagePage.runUsage).toEqual([
      {
        run: run2,
        usage: {
          turns: 2,
          input: 700,
          output: 250,
          cachedRead: 0,
          cachedWrite: 0,
          thought: 0,
          total: 950,
          costUsd: 0.025,
        },
      },
      {
        run: run1,
        usage: {
          turns: 2,
          input: 1500,
          output: 300,
          cachedRead: 600,
          cachedWrite: 100,
          thought: 50,
          total: 2550,
          costUsd: 0.02,
        },
      },
    ]);

    expect(out.total.agentCalls).toEqual([
      {
        harness: "claude",
        model: "claude-sonnet-4-6",
        calls: 1,
        ms: 50,
        usage: {
          turns: 2,
          input: 1500,
          output: 300,
          cachedRead: 600,
          cachedWrite: 100,
          thought: 50,
          total: 2550,
          costUsd: 0.02,
        },
      },
      {
        harness: "codex",
        model: "gpt-5.4",
        calls: 0,
        usage: {
          turns: 2,
          input: 700,
          output: 250,
          cachedRead: 0,
          cachedWrite: 0,
          thought: 0,
          total: 950,
          costUsd: 0.025,
        },
      },
    ]);

    const inspected1 = inspectRun(journal, run1);
    expect(inspected1?.usage).toEqual(usagePage.runUsage?.[1]?.usage);
    expect(inspected1?.sessions?.[0]?.usage).toEqual(usagePage.runUsage?.[1]?.usage);

    const inspected2 = inspectRun(journal, run2);
    expect(inspected2?.usage).toEqual(usagePage.runUsage?.[0]?.usage);
    expect(inspected2?.sessions?.[0]?.usage).toEqual(usagePage.runUsage?.[0]?.usage);
  });

  test("a transfer moves future turns only and exposes missing usage and prices separately", () => {
    const journal = new MemoryJournal();
    const wf = WorkflowId.parse("wf-a1b2c3d4");
    const version = WorkflowVersion.parse("a".repeat(64));
    const a = RunId.parse("run-00000001");
    const b = RunId.parse("run-00000002");
    const actor: Actor = {kind:"plugin",plugin:"workflow"};
    let n=0;
    function write(type: RecordTypeName, data: unknown) {
      journal.append({id:recordId("usage-"+ ++n),type,data,actor}, timestamp(1_700_000_000_000+n));
    }
    for (const run of [a,b]) {
      write(RunRequested.name,{run, workflow:wf,version,file:"/tmp/job.ts",args:{}});
      write(RunStarted.name,{run,file:"/tmp/job.ts",args:{}});
    }
    const session="codex continued";
    write(SessionStarted.name,{session,id:"s-000001",run:a});
    const first = {session,turn:1,usage:{input:80,output:20,costUsd:0.01,scope:"cumulative"}};
    write(SessionTurnEnded.name,first);
    write(SessionTurnEnded.name,{session,turn:2});
    write(SessionTransferred.name,{session,fromRun:a,toRun:b});
    write(SessionTurnEnded.name,first);
    write(SessionTurnEnded.name,{session,turn:3,usage:{input:160,output:40,scope:"cumulative"}});
    write(SessionTurnEnded.name,{session,turn:4,usage:{input:1,output:2,incomplete:true}});
    for (const run of [a,b]) write(RunFinished.name,{run,outcome:{status:"done",result:"ok"}});
    const firstRun=inspectRun(journal,a);
    const secondRun=inspectRun(journal,b);
    expect(firstRun?.usage).toMatchObject({total:100,turns:1,costUsd:0.01});
    expect(secondRun?.usage).toMatchObject({total:103,turns:2});
    expect(firstRun?.usageCoverage).toEqual({ended:2,reported:1,priced:1,incomplete:0});
    expect(secondRun?.usageCoverage).toEqual({ended:2,reported:2,priced:0,incomplete:1});
    const fold = new StatsFold();
    fold.catchUp(journal);
    const page=fold.answer({id:wf,section:"runUsage"});
    expect(page.runUsage?.find(row=>row.run===b)?.usage).toEqual(secondRun?.usage);
    expect(fold.answer({id:wf}).total.usage).toMatchObject({turns:3,total:203,costUsd:0.01});
  });

  test("omits usage and runUsage when no SessionTurnEnded reported usage", () => {
    const journal = new MemoryJournal();
    const run1 = RunId.parse("run-00000003");
    const actor1: Actor = { kind: "plugin", plugin: "workflow" };
    journal.append(
      { id: recordId("nu-req"), type: RunRequested.name, data: { run: run1, file: "/tmp/nu.ts", args: {} }, actor: actor1 },
      timestamp(1_700_000_000_000),
    );
    journal.append(
      { id: recordId("nu-ss"), type: SessionStarted.name, data: { session: "codex no-data", id: "s-000003", run: run1 }, actor: actor1 },
      timestamp(1_700_000_000_100),
    );
    journal.append(
      { id: recordId("nu-end"), type: SessionTurnEnded.name, data: { session: "codex no-data", turn: 1 }, actor: actor1 },
      timestamp(1_700_000_000_200),
    );
    journal.append(
      { id: recordId("nu-fin"), type: RunFinished.name, data: { run: run1, outcome: { status: "done", result: "ok" } }, actor: actor1 },
      timestamp(1_700_000_001_000),
    );

    const fold = new StatsFold();
    fold.catchUp(journal);
    const out = fold.answer({});
    expect(out.total.usage).toBeUndefined();
    expect(fold.answer({ section: "runUsage" }).runUsage).toEqual([]);
    expect(inspectRun(journal, run1)?.usage).toBeUndefined();
    expect(inspectRun(journal, run1)?.usageCoverage).toEqual({ended:1,reported:0,priced:0,incomplete:0});
  });

  test("Cockpit usage formatters render compact tokens, costs, and breakdown tooltips", () => {
    expect(formatTokens(420)).toBe("420");
    expect(formatTokens(12_400)).toBe("12.4k");
    expect(formatTokens(1_500_000)).toBe("1.5M");
    expect(formatCostUsd(0)).toBe("$0");
    expect(formatCostUsd(0.0042)).toBe("$0.0042");
    expect(formatCostUsd(0.15)).toBe("$0.15");

    const sample = {
      turns: 2,
      input: 1000,
      output: 250,
      cachedRead: 500,
      cachedWrite: 0,
      thought: 100,
      total: 1850,
      costUsd: 0.025,
    };
    expect(formatUsageCompact(sample)).toBe("1.9k tok · $0.03");
    expect(formatUsageDetail(sample)).toBe("вход 1k · выход 250 · кэш 500 · мысли 100 · $0.03");
    expect(formatUsageCompact({ ...sample, costUsd: 0 })).toBe("1.9k tok");
  });
});
