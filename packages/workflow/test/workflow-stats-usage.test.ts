import { describe, expect, test } from "bun:test";

import { CORE_TYPES, recordId, seq, timestamp } from "@niwa-labs/core";
import type { Actor, InvocationId, JournalQuery, JournalReader, RecordId, RecordTypeName, Seq, StoredRecord, Timestamp } from "@niwa-labs/core";
import { modelName } from "@niwa-labs/harness";
import { SessionModel, SessionStarted, SessionTurnEnded } from "@niwa-labs/sessions/records";

import { inspectRun } from "../src/inspect.ts";
import { RunFinished, RunId, RunRequested, RunStarted, WorkflowId, WorkflowVersion } from "../src/records.ts";
import { StatsFold } from "../src/stats.ts";
import { formatCostUsd, formatTokens, formatUsageCompact, formatUsageDetail } from "../src/cockpit/usage.ts";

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
    const inv1 = "inv-1" as InvocationId;
    const inv2 = "inv-2" as InvocationId;
    const actor1: Actor = { kind: "handler", handler: "workflow", invocation: inv1 };
    const actor2: Actor = { kind: "handler", handler: "workflow", invocation: inv2 };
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
      { id: recordId("r1-i1"), type: CORE_TYPES.stepIntent, data: { invocation: inv1, key: "call-1", action: "session.start.ask", operationId: "op-1", input: {} }, actor: actor1 },
      timestamp(t0 + 20),
    );
    journal.append(
      {
        id: recordId("r1-i2"),
        type: CORE_TYPES.stepIntent,
        data: { invocation: inv1, key: "call-1.step-1", action: "session.start", operationId: "op-2", input: { harness: "claude", prompt: "hi" } },
        actor: actor1,
      },
      timestamp(t0 + 25),
    );
    journal.append(
      { id: recordId("r1-ss"), type: SessionStarted.name, data: { session: "claude s1", id: "s-000001", run: run1 }, actor: actor1 },
      timestamp(t0 + 30),
    );
    journal.append(
      {
        id: recordId("r1-o2"),
        type: CORE_TYPES.stepOutcome,
        data: { invocation: inv1, key: "call-1.step-1", outcome: { status: "completed", value: { ref: "claude s1" } } },
        actor: actor1,
      },
      timestamp(t0 + 35),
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
        type: CORE_TYPES.stepOutcome,
        data: { invocation: inv1, key: "call-1", outcome: { status: "completed", value: "ok" } },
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
    expect(out.total.runUsage).toEqual([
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
    ]);

    expect(out.total.agentCalls).toEqual([
      {
        harness: "claude",
        model: "claude-sonnet-4-6",
        calls: 1,
        failed: 0,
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
        failed: 0,
        ms: 0,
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
    expect(inspected1?.usage).toEqual(out.total.runUsage?.[0]?.usage);
    expect(inspected1?.sessions[0]?.usage).toEqual(out.total.runUsage?.[0]?.usage);

    const inspected2 = inspectRun(journal, run2);
    expect(inspected2?.usage).toEqual(out.total.runUsage?.[1]?.usage);
    expect(inspected2?.sessions[0]?.usage).toEqual(out.total.runUsage?.[1]?.usage);
  });

  test("omits usage and runUsage when no SessionTurnEnded reported usage", () => {
    const journal = new MemoryJournal();
    const run1 = RunId.parse("run-00000003");
    const inv1 = "inv-nu" as InvocationId;
    const actor1: Actor = { kind: "handler", handler: "workflow", invocation: inv1 };
    journal.append(
      { id: recordId("nu-req"), type: RunRequested.name, data: { run: run1, file: "/tmp/nu.ts", args: {} }, actor: actor1 },
      timestamp(1_700_000_000_000),
    );
    journal.append(
      { id: recordId("nu-fin"), type: RunFinished.name, data: { run: run1, outcome: { status: "done", result: "ok" } }, actor: actor1 },
      timestamp(1_700_000_001_000),
    );

    const fold = new StatsFold();
    fold.catchUp(journal);
    const out = fold.answer({});
    expect(out.total.usage).toBeUndefined();
    expect(out.total.runUsage).toBeUndefined();
    expect(inspectRun(journal, run1)?.usage).toBeUndefined();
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
