/**
 * Deterministic bounds for the sanitized tool/round telemetry collector:
 * - dirty buffers flush on a bounded timer even without another event (idle tail)
 * - smaller batches flush promptly, while burst caps keep journal writes coalesced
 * - settlement flushes immediately, and cleanup cancels pending timers
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import type { SessionEvent } from "@niwa-labs/harness";
import type { DrizzleDb } from "@niwa-labs/plugin";

import { SESSIONS_MIGRATIONS } from "../src/db.ts";
import type { SessionRef } from "../src/identity.ts";
import {
  MAX_TOOL_DELTA_BYTES,
  MAX_TOOL_DELTA_ENTRIES,
  MAX_TOOL_DELTA_FLUSH_DELAY_MS,
  TOOL_DELTA_BATCH_ENTRIES,
  TOOL_DELTA_MIN_FLUSH_INTERVAL_MS,
  ToolFactsCollector,
} from "../src/tool-facts.ts";

const REF = "claude telemetry-1" as SessionRef;
const OP = "op-1";

interface EmittedDelta {
  readonly rev: number;
  readonly entries: readonly { readonly callId: string; readonly status: string }[];
  readonly rounds: readonly { readonly roundId: string }[];
}

function createTestDb(): { sqlite: Database; client: DrizzleDb } {
  const sqlite = new Database(":memory:");
  for (const migration of SESSIONS_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
  }
  const client = drizzle(sqlite) as unknown as DrizzleDb;
  return { sqlite, client };
}

function createDeterministicEnv(startMs = 10_000) {
  let now = startMs;
  const timers: Array<{ at: number; fn: () => void | Promise<void>; cancelled: boolean }> = [];
  const deltas: EmittedDelta[] = [];
  const { sqlite, client } = createTestDb();
  const collector = new ToolFactsCollector({
    db: () => client,
    transaction: (fn) => fn(client),
    now: () => now,
    schedule: (at, fn) => {
      const timer = { at, fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    emitDelta: (delta) => {
      deltas.push(delta);
    },
  });

  const pendingTimers = (): number => timers.filter((timer) => !timer.cancelled).length;

  const advance = (ms: number): void => {
    const target = now + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      now = Math.max(now, due.at);
      void due.fn();
    }
    now = target;
  };

  const call = (callId: string, at = now) => {
    collector.observe({
      session: REF,
      op: OP,
      attempt: 1,
      event: { kind: "tool-call", callId, name: "read_file", at } as SessionEvent,
    });
  };

  const result = (callId: string, at = now) => {
    collector.observe({
      session: REF,
      op: OP,
      attempt: 1,
      event: { kind: "tool-result", callId, name: "read_file", ok: true, at } as SessionEvent,
    });
  };

  return { collector, deltas, pendingTimers, advance, call, result, sqlite, now: () => now };
}

describe("ToolFactsCollector bounded dirty flush", () => {
  test("flushes dirty facts on a bounded timer and leaves an idle tail flush without another event", () => {
    const env = createDeterministicEnv(10_000);
    try {
      env.call("call-1");
      expect(env.deltas).toHaveLength(0);
      expect(env.pendingTimers()).toBe(1);

      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS - 1);
      expect(env.deltas).toHaveLength(0);
      env.advance(1);
      expect(env.deltas).toHaveLength(1);
      expect(env.deltas[0]!.entries).toEqual([expect.objectContaining({ callId: "call-1", status: "pending" })]);
      expect(env.pendingTimers()).toBe(0);

      // The turn goes quiet after one result: the trailing dirty state still flushes on the timer.
      env.result("call-1");
      expect(env.deltas).toHaveLength(1);
      expect(env.pendingTimers()).toBe(1);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS);
      expect(env.deltas).toHaveLength(2);
      expect(env.deltas[1]!.entries).toEqual([expect.objectContaining({ callId: "call-1", status: "done" })]);
      expect(env.pendingTimers()).toBe(0);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS * 2);
      expect(env.deltas).toHaveLength(2);
    } finally {
      env.collector.dispose();
      env.sqlite.close();
    }
  });

  test("continuous trickle does not reset the timer beyond the bounded delay and flushes dirty facts together", () => {
    const env = createDeterministicEnv(10_000);
    try {
      env.call("call-1");
      env.advance(2_000);
      env.call("call-2");
      expect(env.deltas).toHaveLength(0);

      // The timer remains due 3s after the first dirty fact, not 3s after the latest event.
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS - 2_000 - 1);
      expect(env.deltas).toHaveLength(0);
      env.advance(1);
      expect(env.deltas).toHaveLength(1);
      expect(env.deltas[0]!.entries.map((entry) => entry.callId)).toEqual(["call-1", "call-2"]);
      expect(env.pendingTimers()).toBe(0);
    } finally {
      env.collector.dispose();
      env.sqlite.close();
    }
  });

  test("flushes smaller batches promptly but coalesces a burst within the minimum interval and hard caps", () => {
    const env = createDeterministicEnv(10_000);
    try {
      for (let index = 1; index <= TOOL_DELTA_BATCH_ENTRIES; index += 1) {
        env.call(`batch-${String(index)}`);
      }
      expect(env.deltas).toHaveLength(1);
      expect(env.deltas[0]!.entries).toHaveLength(TOOL_DELTA_BATCH_ENTRIES);
      expect(env.pendingTimers()).toBe(0);

      // A burst beyond the first batch stays coalesced until the bounded timer, then flushes whole.
      for (let index = TOOL_DELTA_BATCH_ENTRIES + 1; index <= TOOL_DELTA_BATCH_ENTRIES + 24; index += 1) {
        env.call(`batch-${String(index)}`);
      }
      expect(env.deltas).toHaveLength(1);
      expect(env.pendingTimers()).toBe(1);
      env.advance(TOOL_DELTA_MIN_FLUSH_INTERVAL_MS - 1);
      expect(env.deltas).toHaveLength(1);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS - (TOOL_DELTA_MIN_FLUSH_INTERVAL_MS - 1));
      expect(env.deltas).toHaveLength(2);
      expect(env.deltas[1]!.entries).toHaveLength(24);
      expect(env.pendingTimers()).toBe(0);

      for (const delta of env.deltas) {
        expect(delta.entries.length).toBeLessThanOrEqual(MAX_TOOL_DELTA_ENTRIES);
        expect(Buffer.byteLength(JSON.stringify(delta), "utf8")).toBeLessThanOrEqual(MAX_TOOL_DELTA_BYTES);
      }
      const allCallIds = env.deltas.flatMap((delta) => delta.entries.map((entry) => entry.callId));
      expect(new Set(allCallIds).size).toBe(TOOL_DELTA_BATCH_ENTRIES + 24);
    } finally {
      env.collector.dispose();
      env.sqlite.close();
    }
  });

  test("settlement flushes immediately and cancels the timer; rejected attempts and dispose clean up pending timers", () => {
    const env = createDeterministicEnv(10_000);
    try {
      env.call("settle-1");
      expect(env.pendingTimers()).toBe(1);
      env.collector.settleAttempt({ session: REF, op: OP, attempt: 1, turn: 1, outcome: "completed" });
      expect(env.deltas).toHaveLength(1);
      expect(env.deltas[0]!.entries.map((entry) => entry.callId)).toEqual(["settle-1"]);
      expect(env.pendingTimers()).toBe(0);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS * 2);
      expect(env.deltas).toHaveLength(1);

      // Rejected before model drops the buffer and its timer without emitting a delta.
      env.call("reject-1");
      expect(env.pendingTimers()).toBe(1);
      env.collector.settleAttempt({
        session: REF,
        op: OP,
        attempt: 1,
        outcome: "failed",
        rejectedBeforeModel: true,
      });
      expect(env.pendingTimers()).toBe(0);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS);
      expect(env.deltas).toHaveLength(1);

      // Disposing cancels every pending timer and discards dirty state.
      env.call("dispose-1");
      expect(env.pendingTimers()).toBe(1);
      env.collector.dispose();
      expect(env.pendingTimers()).toBe(0);
      env.advance(MAX_TOOL_DELTA_FLUSH_DELAY_MS);
      expect(env.deltas).toHaveLength(1);
    } finally {
      env.collector.dispose();
      env.sqlite.close();
    }
  });
});
