// A message larger than a record holds: the queued turn keeps its text as an artifact, the
// journal and SQLite stay compact, the agent's session receives the whole text, and legacy
// inline rows still decode.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { actionName, agent as agentAddress } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { FAKE_HARNESS, baseStack, createNiwa, eventually, openBoxes, tempHome } from "@niwa-labs/testing";
import type { Host } from "@niwa-labs/testing";

import { AgentTurnQueued, AGENT_MIGRATIONS, AgentStore, agents, turnText } from "../src/index.ts";

const BIG = 450_000;
const MESSAGE_SEND = actionName("message.send");

async function until(niwa: Host, type: string, count: number): Promise<void> {
  await eventually(
    async () => (await niwa.records.read({ types: [type] })).length >= count,
    10_000,
    `fewer than ${String(count)} ${type} records were written`,
  );
}

test("a >400 KiB message to an agent keeps a compact journal turn, delivers the whole text, and leaves inline turns inline", async () => {
  const home = await tempHome();
  const stack = baseStack({ sandbox: openBoxes() });
  const niwa = createNiwa({ home: home.path });
  niwa.use(
    ...stack.plugins,
    agents({ agents: [{ name: "rin", harness: FAKE_HARNESS, prompt: "Keep the owner's work in order." }], digests: false }),
  );
  await niwa.serve();
  try {
    await niwa.call(MESSAGE_SEND, {
      from: { kind: "owner" },
      to: agentAddress("rin"),
      body: { type: "update", text: "kept inline" },
    });
    await until(niwa, "agent.turn.delivered", 1);

    const first = (await niwa.records.read({ types: ["agent.turn.queued"] }))[0]!.data as {
      turn: string;
      text: string;
      textArtifact?: ArtifactRef;
    };
    expect(first.text).toBe("kept inline");
    expect(first.textArtifact).toBeUndefined();
    expect(stack.fake?.control.started[0]).toContain("A message from the owner:\nkept inline");

    const text = `start-${String(BIG)}-${`a`.repeat(BIG)}-end`;
    const totalBytes = Buffer.byteLength(text);
    await niwa.call(MESSAGE_SEND, {
      from: { kind: "owner" },
      to: agentAddress("rin"),
      body: { type: "update", text },
    });
    await until(niwa, "agent.turn.delivered", 2);

    const queued = (await niwa.records.read({ types: ["agent.turn.queued"] })).map((record) => record.data);
    expect(queued).toHaveLength(2);
    const big = queued[1] as { turn: string; text: string; textArtifact?: ArtifactRef };
    expect(big.textArtifact?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(queued[1]))).toBeLessThan(16 * 1024);
    expect(big.text).toContain(String(totalBytes));
    const hex = big.textArtifact!.digest.slice("sha256:".length);
    expect(big.text).toContain(`<home>/artifacts/${hex}`);
    expect(Buffer.from(niwa.artifacts.read(big.textArtifact!)).toString("utf8")).toBe(text);

    const row = niwa.db.sqlite
      .query("SELECT text, text_artifact_json FROM agent_turns WHERE turn = ?")
      .get(big.turn) as { readonly text: string; readonly text_artifact_json: string };
    expect(Buffer.byteLength(row.text)).toBeLessThan(4096);
    expect((JSON.parse(row.text_artifact_json) as ArtifactRef).digest).toBe(big.textArtifact!.digest);

    expect(stack.fake?.control.sent).toHaveLength(2);
    expect(stack.fake?.control.sent[0]).toContain("kept inline");
    expect(stack.fake?.control.sent[1]).toBe(turnText({ kind: "message", author: { kind: "owner" }, text }));
  } finally {
    await niwa.close().catch(() => undefined);
    await home.cleanup();
  }
}, 30_000);

test("legacy inline turn rows and artifact-backed rows decode whole after the artifact column is added", () => {
  const sqlite = new Database(":memory:");
  sqlite.exec(AGENT_MIGRATIONS[0]!.sql!);
  sqlite
    .query(
      "INSERT INTO agent_turns (turn, agent, seq, kind, status, author_json, text) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run("msg-111111", "rin", 1, "message", "queued", JSON.stringify({ kind: "owner" }), "kept inline");
  for (const migration of AGENT_MIGRATIONS.slice(1)) sqlite.exec(migration.sql!);

  const text = `artifact-${`z`.repeat(40_000)}`;
  const bytes = new TextEncoder().encode(text);
  const ref: ArtifactRef = {
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size: bytes.byteLength,
    type: "text/plain; charset=utf-8",
  };
  const artifacts: ArtifactStore = {
    put: () => ref,
    writer() {
      throw new Error("the test does not write artifacts");
    },
    read(given) {
      if (given.digest !== ref.digest) throw new Error(`missing artifact ${given.digest}`);
      return bytes;
    },
  };
  const client = drizzle(sqlite);
  const db: PluginDb = {
    migrate: () => undefined,
    client,
    drizzle: client,
    sqlite,
    open: true,
    appliedMigrations: () => [],
    transaction: <T>(fn: (tx: PluginDbTransaction) => T) =>
      fn(Object.assign(Object.create(client), { client, sqlite }) as PluginDbTransaction),
  };
  const store = new AgentStore(db, artifacts);
  store.recordTurnQueued(
    client,
    AgentTurnQueued.schema.parse({
      agent: "rin",
      turn: "msg-222222",
      kind: "message",
      author: { kind: "owner" },
      text: "bounded stub",
      textArtifact: ref,
    }),
    2,
  );

  expect(store.turnById("msg-111111")?.text).toBe("kept inline");
  expect(store.turnById("msg-222222")?.text).toBe(text);
  expect(store.waitingOf("rin").map((turn) => turn.text)).toEqual(["kept inline", text]);
});
