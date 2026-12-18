import { describe, expect, test } from "bun:test";

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { SESSIONS_MIGRATIONS, sessionOperationTable } from "../src/db.ts";
import type { SessionRef } from "../src/identity.ts";
import { OperationsLedger, TERMINAL_STATES } from "../src/operations.ts";
import type { DrizzleDb } from "../src/db.ts";
import { QuotaPolicy } from "../src/quota.ts";

/** A ledger over an in-memory sessions store, enough to ask what a session still has to do. */
function ledgerOf(): { ledger: OperationsLedger; db: DrizzleDb; close: () => void } {
  const sqlite = new Database(":memory:");
  for (const migration of SESSIONS_MIGRATIONS) {
    for (const statement of migration.sql.split(";")) {
      const sql = statement.trim();
      if (sql.length > 0) sqlite.exec(sql);
    }
  }
  const db = drizzle(sqlite) as unknown as DrizzleDb;
  const ledger = new OperationsLedger({
    db: () => db,
    transaction: (fn) => fn(db),
    policy: new QuotaPolicy({}),
    now: () => 1_000,
  });
  return { ledger, db, close: () => sqlite.close() };
}

function insertOp(db: DrizzleDb, op: string, session: SessionRef, state: string, attempt = 0): void {
  db.insert(sessionOperationTable)
    .values({
      op,
      actor: "owner",
      clientKey: op,
      digest: "d",
      action: "session.ask",
      inputRef: "ref",
      grantRef: "owner",
      originKind: "host",
      route: JSON.stringify({ scopes: [] }),
      policy: "{}",
      state,
      phase: "queued",
      attempt,
      rev: 1,
      created: 1,
      session,
    } as never)
    .run();
}

describe("OperationsLedger attempt fencing", () => {
  test("a stale attempt neither binds a session nor records a success", () => {
    const { ledger, db, close } = ledgerOf();
    try {
      const mine = "fake native-1" as SessionRef;
      // The operation is on its second attempt.
      insertOp(db, "op-fenced", mine, "running", 2);

      // An outcome of the first attempt arrives late: it binds nothing and records nothing.
      ledger.markRunning({ op: "op-fenced", attempt: 1, session: "fake native-late" as SessionRef });
      ledger.recordSuccess({ op: "op-fenced", attempt: 1, session: mine, milestone: "answer", resultPayload: { ok: true } });
      expect(ledger.getOperation("op-fenced")?.session).toBe(mine);
      expect(ledger.getOperation("op-fenced")?.state).toBe("running");

      // The attempt the operation is on speaks for it.
      ledger.markRunning({ op: "op-fenced", attempt: 2, session: "fake native-2" as SessionRef });
      expect(ledger.getOperation("op-fenced")?.session).toBe("fake native-2");
      ledger.recordSuccess({ op: "op-fenced", attempt: 2, session: "fake native-2" as SessionRef, milestone: "answer", resultPayload: { ok: true } });
      expect(ledger.getOperation("op-fenced")?.state).toBe("succeeded");
    } finally {
      close();
    }
  });

  test("a cancelled operation is never made succeeded by an outcome that arrives after the stop", () => {
    const { ledger, db, close } = ledgerOf();
    try {
      const mine = "fake native-3" as SessionRef;
      insertOp(db, "op-stopped", mine, "running", 1);
      expect(ledger.cancel("op-stopped", "run:r", "stopped").state).toBe("cancelling");
      ledger.confirmCancelled("op-stopped", "stopped");
      ledger.recordSuccess({ op: "op-stopped", attempt: 1, session: mine, milestone: "answer", resultPayload: { ok: true } });
      expect(ledger.inspect("op-stopped").status).toBe("cancelled");
    } finally {
      close();
    }
  });
});

describe("OperationsLedger.hasPendingWorkForSession", () => {
  test("unresolved work holds a session, and terminal work does not", () => {
    const { ledger, db, close } = ledgerOf();
    try {
      const session = "fake native-1" as SessionRef;
      // Every state a session is still waiting on counts, an uncertain delivery among them: its
      // outcome can only be settled against the process that holds it.
      for (const state of ["prepared", "queued", "reserved", "dispatching", "running", "retry_due", "cancelling", "uncertain"]) {
        insertOp(db, `op-${state}`, "fake native-state" as SessionRef, state);
        expect(ledger.hasPendingWorkForSession("fake native-state" as SessionRef)).toBe(true);
      }
      for (const state of TERMINAL_STATES) {
        insertOp(db, `op-terminal-${state}`, session, state);
      }
      expect(ledger.hasPendingWorkForSession(session)).toBe(false);
      expect(ledger.hasPendingWorkForSession("fake native-unknown" as SessionRef)).toBe(false);
    } finally {
      close();
    }
  });
});
