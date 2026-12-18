/**
 * A failed turn a live harness settled itself (`delivery: "delivered"`) must settle the operation as
 * failed, release its pool charge and let the session's queued turn go at once; the same failure
 * whose delivery nobody can vouch for (a crash, a disconnect, a timeout) still sits `uncertain`
 * holding the charge, and the queued turn waits for an owner.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import type { DrizzleDb } from "@niwa-labs/plugin";

import { SESSIONS_MIGRATIONS, sessionAttemptTable, sessionChargeTable } from "../src/db.ts";
import type { SessionRef } from "../src/identity.ts";
import { OperationsLedger } from "../src/operations.ts";
import { QuotaPolicy } from "../src/quota.ts";
import type { ExtendedTurnFailure } from "../src/resilience.ts";

const BASE_TIME = 1_760_000_000_000;
const SESSION: SessionRef = "s-delivered-1";

function createLedger(): {
  sqlite: Database;
  client: DrizzleDb;
  ledger: OperationsLedger;
  records: Array<{ type: string; data: unknown }>;
  close(): void;
} {
  const sqlite = new Database(":memory:");
  for (const m of SESSIONS_MIGRATIONS) {
    if (m.sql) sqlite.exec(m.sql);
  }
  const client = drizzle(sqlite) as unknown as DrizzleDb;
  const records: Array<{ type: string; data: unknown }> = [];
  const policy = new QuotaPolicy({
    quotas: {
      strict: false,
      pools: { "anth-main": { concurrency: 1 } },
      routes: { ncode: { default: { pool: "anth-main" } } },
    },
  });
  const ledger = new OperationsLedger({
    db: () => client,
    transaction: (fn) => fn(client),
    policy,
    now: () => BASE_TIME,
    emitRecord: async (type, data) => {
      records.push({ type: type.name, data });
    },
  });
  return { sqlite, client, ledger, records, close: () => { ledger.dispose(); sqlite.close(); } };
}

/** Admit one turn-bearing operation for `SESSION`, dispatch it and mark it running. */
async function admitTurn(
  env: ReturnType<typeof createLedger>,
  op: string,
): Promise<{ readonly op: string; readonly attempt: number }> {
  const route = env.ledger.policy.resolve("ncode");
  const lease = await env.ledger.admit({
    op,
    actor: "owner",
    action: "session.send",
    session: SESSION,
    route,
  });
  env.ledger.beginDispatch(lease, {});
  env.ledger.markRunning({ op: lease.op, attempt: lease.attempt, session: SESSION });
  return lease;
}

function chargeCount(env: ReturnType<typeof createLedger>, op: string): number {
  return env.client.select().from(sessionChargeTable).all().filter((row) => row.op === op).length;
}

function attemptOf(env: ReturnType<typeof createLedger>, op: string) {
  return env.client.select().from(sessionAttemptTable).all().find((row) => row.op === op);
}

/** Resolve to `admitted` when `candidate` is admitted before `ms` passes, else `still-queued`. */
async function raceAdmit(candidate: Promise<unknown>, ms = 60): Promise<"admitted" | "still-queued"> {
  return Promise.race([
    candidate.then(() => "admitted" as const),
    new Promise<"still-queued">((resolve) => setTimeout(() => resolve("still-queued"), ms)),
  ]);
}

describe("a delivered failed turn settles and lets the queued turn go", () => {
  test("stop with the charge released, the operation failed, and turn 2 dispatched at once", async () => {
    const env = createLedger();
    try {
      // Turn 1 ran: it took the pool's one slot and, like a tool-bearing turn, committed side effects.
      const first = await admitTurn(env, "op-1");
      expect(chargeCount(env, first.op)).toBeGreaterThan(0);

      // Ncode's own turn failure (`terminal_empty`) after tool calls: delivered, so the turn is over.
      const failure: ExtendedTurnFailure = {
        kind: "harness",
        code: "turn_failed",
        delivery: "delivered",
      };
      const decision = env.ledger.recordFailure({
        op: first.op,
        attempt: first.attempt,
        failure,
        delivery: "delivered",
        hasCommittedSideEffects: true,
        errorMessage: "terminal_empty",
      });
      expect(decision.disposition).toBe("stop");
      expect(decision.retryClass).toBe("none");

      // Terminal failed, never uncertain: no reconcile, no owner resolution needed.
      const row = env.ledger.getOperation(first.op);
      expect(row?.state).toBe("failed");
      expect(row?.phase).toBe("done");
      // The charge is gone, so the pool slot is free again.
      expect(chargeCount(env, first.op)).toBe(0);
      // The attempt keeps the delivery that settled it.
      expect(attemptOf(env, first.op)?.delivery).toBe("delivered");
      expect(attemptOf(env, first.op)?.state).toBe("failed");

      // The queued turn 2 is admitted without anyone resolving anything by hand.
      const second = await raceAdmit(admitTurn(env, "op-2"));
      expect(second).toBe("admitted");
      expect(env.ledger.getOperation("op-2")?.state).toBe("running");
    } finally {
      env.close();
    }
  });

  test("the same failure with unknown delivery still holds the charge and keeps turn 2 queued", async () => {
    const env = createLedger();
    try {
      const first = await admitTurn(env, "op-1");

      // A crash, a disconnect or a timeout: nobody can say what the provider did with the turn.
      const decision = env.ledger.recordFailure({
        op: first.op,
        attempt: first.attempt,
        failure: { kind: "harness", code: "timeout", delivery: "unknown" },
        delivery: "unknown",
        hasCommittedSideEffects: true,
        errorMessage: "the control side stopped answering",
      });
      expect(decision.disposition).toBe("uncertain");

      expect(env.ledger.getOperation(first.op)?.state).toBe("uncertain");
      expect(chargeCount(env, first.op)).toBeGreaterThan(0);
      expect(attemptOf(env, first.op)?.delivery).toBe("unknown");

      // The pool's one slot is still held, so turn 2 waits for an owner to resolve the operation.
      expect(await raceAdmit(admitTurn(env, "op-2"))).toBe("still-queued");
      expect(env.ledger.getOperation("op-2")?.state).toBe("queued");
    } finally {
      env.close();
    }
  });

  test("a delivered retryable failure stops instead of resending the turn it already ran", async () => {
    const env = createLedger();
    try {
      const first = await admitTurn(env, "op-1");

      // A rate-limit the live harness itself reported for a turn that is over: the gate is still
      // recorded for siblings, but this turn is not resent on top of its own side effects.
      const decision = env.ledger.recordFailure({
        op: first.op,
        attempt: first.attempt,
        failure: {
          kind: "rate-limit",
          code: "subscription_exhausted",
          delivery: "delivered",
          limit: {
            class: "burst",
            scope: "account",
            observedAtMs: BASE_TIME,
            source: "provider:subscription",
            confidence: "verified",
          },
        },
        delivery: "delivered",
        hasCommittedSideEffects: true,
        errorMessage: "subscription_exhausted",
      });
      expect(decision.disposition).toBe("stop");
      expect(decision.retryClass).toBe("rate-limit");
      expect(decision.gateUpdates.length).toBeGreaterThan(0);
      expect(env.ledger.getOperation(first.op)?.state).toBe("failed");
      expect(chargeCount(env, first.op)).toBe(0);
    } finally {
      env.close();
    }
  });
});
