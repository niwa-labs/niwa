/**
 * SQLite fixtures for the OpenCode reading conformance suite.
 *
 * Writes an `opencode.db` under `<dir>/opencode/opencode.db` populated with `session_v2` and
 * `session_message` rows matching OpenCode's storage schema for every conformance scenario.
 */

import { Database } from "bun:sqlite";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { harnessId, sessionId } from "@niwa-labs/harness";
import type { FixtureResult, FixtureWriter, Scenario } from "@niwa-labs/harness";

/** The installation id the fixtures are written for; the suite opens its reading side with it. */
export const FIXTURE_HARNESS = harnessId("opencode-fake");

/** The session spawned inside the `nested` scenario's session. */
const CHILD = "ses_subagent_fixture";

type MessageRow = Record<string, unknown>;

const userMessage = (id: string, text: string, created: number): MessageRow => ({
  id,
  time: { created },
  type: "user",
  text,
});

const assistantMessage = (id: string, created: number, content: readonly unknown[], completed = true): MessageRow => ({
  id,
  time: { created, ...(completed ? { completed: created + 100 } : {}) },
  type: "assistant",
  agent: "build",
  model: { id: "fixture-model", providerID: "fixture" },
  content: [...content],
});

function messagesOf(scenario: Scenario): MessageRow[] {
  const start = [
    userMessage("m_user", "hello", 1_000),
    assistantMessage("m_answer", 1_010, [{ type: "text", text: "hi there" }]),
  ];
  switch (scenario) {
    case "running":
      return [...start, assistantMessage("m_final", 1_020, [{ type: "text", text: "the finished answer" }], false)];
    case "nested":
      return [
        ...start,
        assistantMessage("m_tool", 1_020, [
          {
            type: "tool",
            id: "call_1",
            name: "task",
            state: { status: "completed", input: { description: "work" }, content: [{ type: "text", text: "done" }] },
            time: { created: 1_020, completed: 1_025 },
          },
        ]),
      ];
    case "compaction":
      return [
        ...start,
        {
          id: "m_summary",
          time: { created: 1_020 },
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "what happened so far",
        },
      ];
    case "broken":
      return [...start, { id: "m_odd", time: { created: 1_020 }, type: "frobnicate", shape: "unfamiliar" }];
  }
}

export function fixtureHomeOf(dir: string): string {
  return join(dir, "opencode");
}

export const writeOpencodeFixtures: FixtureWriter = async (dir, scenario) => {
  const home = fixtureHomeOf(dir);
  await mkdir(home, { recursive: true });
  const dbPath = join(home, "opencode.db");
  const native = `ses_fixture-${scenario}`;
  const messages = messagesOf(scenario);

  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        project_id TEXT,
        directory TEXT,
        title TEXT,
        time_created INTEGER,
        time_updated INTEGER,
        cost REAL DEFAULT 0,
        tokens_input INTEGER DEFAULT 0,
        tokens_output INTEGER DEFAULT 0,
        tokens_reasoning INTEGER DEFAULT 0,
        tokens_cache_read INTEGER DEFAULT 0,
        tokens_cache_write INTEGER DEFAULT 0
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        type TEXT,
        seq INTEGER,
        data TEXT
      );
    `);
    const insertSession = db.query(
      "INSERT INTO session_v2 (id, parent_id, project_id, directory, title, time_created, time_updated) VALUES (?, ?, 'prj_fixture', '/work/opencode', NULL, ?, ?)",
    );
    insertSession.run(native, null, 1_000, 1_000 + messages.length * 10);
    if (scenario === "nested") {
      insertSession.run(CHILD, native, 1_030, 1_040);
    }
    const insertMessage = db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
    for (const [index, message] of messages.entries()) {
      insertMessage.run(String(message["id"]), native, String(message["type"]), index + 1, JSON.stringify(message));
    }
    if (scenario === "nested") {
      const childMsg = userMessage("child_user", "work", 1_030);
      insertMessage.run("child_user", CHILD, "user", 1, JSON.stringify(childMsg));
    }
  } finally {
    db.close();
  }

  const result: FixtureResult = {
    session: sessionId(FIXTURE_HARNESS, native),
    ...(scenario === "nested" ? { child: sessionId(FIXTURE_HARNESS, CHILD) } : {}),
    ...(scenario === "compaction" ? { summary: "what happened so far" } : {}),
    ...(scenario === "running"
      ? {
          finish: async () => {
            const conn = new Database(dbPath);
            try {
              const row = conn
                .query<{ data: string }, [string]>("SELECT data FROM session_message WHERE id = ?")
                .get("m_final");
              if (row !== null) {
                const parsed = JSON.parse(row.data) as Record<string, unknown>;
                parsed["time"] = { created: 1_020, completed: 1_100 };
                conn.query("UPDATE session_message SET data = ? WHERE id = ?").run(JSON.stringify(parsed), "m_final");
              }
            } finally {
              conn.close();
            }
          },
        }
      : {}),
    makeUnreadable: () => writeFile(dbPath, "not a sqlite database"),
    remove: async () => {
      await rm(dbPath, { force: true });
    },
  };
  return result;
};
