/**
 * Session origin classification: internal host/handler sessions are background work reported as
 * `origin: "system"` on `sessions.running`, while owner, workflow-run, session and interactive
 * client sessions stay user-visible (`origin: "agent"`).
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { drizzle } from "drizzle-orm/bun-sqlite";

import type { Caller } from "@niwa-labs/core";
import type { DrizzleDb } from "@niwa-labs/plugin";

import { classifySessionBackground, originKindOfCaller } from "../src/classification.ts";
import { SESSION_START_FIELDS } from "../src/actions.ts";
import { SESSIONS_MIGRATIONS, sessionsTable } from "../src/db.ts";
import { SessionStarted, sessionStart } from "../src/index.ts";

describe("session origin classification", () => {
  test("classifies origin kinds: only host and handler default to background", () => {
    const handler: Caller = { kind: "handler", handler: "plugin/action" as never };
    const interactive: Caller = { kind: "client", id: "c1" as never };
    const ownerCaller: Caller = {
      kind: "client",
      id: "c2" as never,
      principal: { kind: "owner", id: "owner" as never },
    };
    const runCaller: Caller = {
      kind: "client",
      id: "c3" as never,
      principal: { kind: "run", id: "run-1" as never },
    };
    const sessionCaller: Caller = {
      kind: "client",
      id: "c4" as never,
      principal: { kind: "session", id: "s-1" as never },
    };

    expect(originKindOfCaller({ kind: "host" })).toBe("host");
    expect(originKindOfCaller(handler)).toBe("handler");
    expect(originKindOfCaller(interactive)).toBe("client");
    expect(originKindOfCaller(ownerCaller)).toBe("owner");
    expect(originKindOfCaller(runCaller)).toBe("workflow");
    expect(originKindOfCaller(sessionCaller)).toBe("session");

    expect(classifySessionBackground("host")).toBe(true);
    expect(classifySessionBackground("handler")).toBe(true);
    expect(classifySessionBackground("owner")).toBe(false);
    expect(classifySessionBackground("workflow")).toBe(false);
    expect(classifySessionBackground("session")).toBe(false);
    expect(classifySessionBackground("client")).toBe(false);
  });

  test("honors the explicit background flag only for internal origins and never suppresses owner, run, session or interactive clients", () => {
    expect(classifySessionBackground("host", false)).toBe(false);
    expect(classifySessionBackground("handler", false)).toBe(false);
    expect(classifySessionBackground("host", true)).toBe(true);
    expect(classifySessionBackground("handler", true)).toBe(true);
    expect(classifySessionBackground("owner", true)).toBe(false);
    expect(classifySessionBackground("workflow", true)).toBe(false);
    expect(classifySessionBackground("session", true)).toBe(false);
    expect(classifySessionBackground("client", true)).toBe(false);
  });

  test("accepts the optional background flag on session.start and persists origin and background on session.started", () => {
    expect(SESSION_START_FIELDS).toContain("background");
    const parsed = sessionStart.input.parse({ harness: "h", prompt: "", background: true });
    expect(parsed.background).toBe(true);
    expect(sessionStart.input.parse({ harness: "h", prompt: "" }).background).toBeUndefined();

    const started = SessionStarted.schema.parse({
      session: "claude native-1",
      id: "s-abc123",
      originKind: "handler",
      background: true,
    });
    expect(started).toMatchObject({ originKind: "handler", background: true });

    // Drizzle migrations are additive and create the classification columns.
    const sqlite = new Database(":memory:");
    try {
      for (const migration of SESSIONS_MIGRATIONS) {
        if (migration.sql) sqlite.exec(migration.sql);
      }
      const client = drizzle(sqlite) as unknown as DrizzleDb;
      client
        .insert(sessionsTable)
        .values({
          ref: "claude native-1",
          id: "s-abc123",
          harness: "claude",
          nativeId: "native-1",
          seed: "seed-1",
          originKind: "handler",
          background: 1,
          state: "idle",
          startedAt: 1,
          stateUpdatedAt: 1,
        })
        .run();
      const row = client.select().from(sessionsTable).get();
      expect(row).toMatchObject({ originKind: "handler", background: 1 });
    } finally {
      sqlite.close();
    }
  });
});
