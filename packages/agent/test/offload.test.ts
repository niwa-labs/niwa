// What an agent reads from a message whose body was kept as an artifact: the whole body reaches
// the queued turn, not the bounded stub the record holds.

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { recordId, seq, timestamp } from "@niwa-labs/core";
import type { ArtifactRef, ArtifactStore, HandlerContext, StoredRecord } from "@niwa-labs/core";
import { Message } from "@niwa-labs/messages/records";
import type { PluginApi } from "@niwa-labs/plugin";

import { agents } from "../src/index.ts";
import type { AgentOptions } from "../src/index.ts";

interface Captured {
  readonly source: { readonly name?: string } | undefined;
  readonly handler: (data: unknown, ctx: HandlerContext, record: StoredRecord) => Promise<void>;
}

function setup(options: AgentOptions, artifacts: ArtifactStore): Captured[] {
  const handlers: Captured[] = [];
  const sqlite = new Database(":memory:");
  const db = drizzle(sqlite);
  const api = {
    declare() {},
    db: {
      open: true,
      client: db,
      migrate(migrations: readonly { readonly sql: string | readonly string[] }[]) {
        for (const migration of migrations) {
          if (typeof migration.sql === "string") sqlite.exec(migration.sql);
          else for (const statement of migration.sql) sqlite.exec(statement);
        }
      },
      transaction<T>(fn: (tx: { readonly client: typeof db }) => T): T {
        return fn({ client: db });
      },
    },
    offer() {},
    offers: () => [],
    action() {},
    actionMeta: () => undefined,
    on(source: Captured["source"], optsOrHandler: unknown, maybeHandler?: unknown) {
      const handler = typeof optsOrHandler === "function" ? optsOrHandler : maybeHandler;
      if (typeof handler === "function") {
        handlers.push({ source, handler: handler as Captured["handler"] });
      }
    },
    subscribers() {},
    service() {},
    summarize() {},
    rights: () => "unlimited",
    narrow: () => ({ rules: { rules: [] } }),
    artifacts,
  } as unknown as PluginApi;
  agents({ agents: [{ name: "rin", harness: "fake", prompt: "Read tasks." }], digests: false, ...options }).setup(api);
  return handlers;
}

function artifactOf(value: unknown): { readonly ref: ArtifactRef; readonly store: ArtifactStore } {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const ref: ArtifactRef = {
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size: bytes.byteLength,
    type: "application/json",
  };
  const store: ArtifactStore = {
    put() {
      return ref;
    },
    writer() {
      throw new Error("the test does not write artifacts");
    },
    read(given) {
      if (given.digest !== ref.digest) throw new Error(`missing artifact ${given.digest}`);
      return bytes;
    },
  };
  return { ref, store };
}

function recordOf(data: unknown): StoredRecord {
  return {
    id: recordId("rec-1"),
    seq: seq(1),
    at: timestamp(1_700_000_000_000),
    type: "message.sent" as StoredRecord["type"],
    data,
    actor: { kind: "host" },
    cause: null,
  } as unknown as StoredRecord;
}

test("an agent receives the whole body of an offloaded message, not its bounded stub", async () => {
  const full = { type: "update" as const, text: "full message text", data: { blob: "z".repeat(20_000) } };
  const { ref, store } = artifactOf(full);
  const handlers = setup({}, store);
  const entry = handlers.find((candidate) => candidate.source?.name === "message.sent:agent");
  expect(entry).toBeDefined();
  const stored = Message.parse({
    id: "msg-111111",
    from: { kind: "owner" },
    to: { kind: "agent", id: "rin" },
    body: { type: "update", text: "bounded stub [artifact]" },
    bodyArtifact: ref,
  });
  const queued: unknown[] = [];
  const ctx = {
    call: async (_action: unknown, input: unknown) => {
      queued.push(input);
      return {};
    },
  } as unknown as HandlerContext;
  await entry!.handler(stored, ctx, recordOf(stored));
  expect(queued).toHaveLength(1);
  const turn = queued[0] as { kind: string; text: string };
  expect(turn.kind).toBe("message");
  expect(turn.text).toContain("full message text");
  expect(turn.text).toContain("z".repeat(1000));
  expect(turn.text).not.toContain("bounded stub");
});

test("a task fact from an offloaded message carries the whole body text to the agent", async () => {
  const full = { type: "result" as const, text: `result-${`r`.repeat(20_000)}`, data: { ok: true } };
  const { ref, store } = artifactOf(full);
  const handlers = setup({}, store);
  const entry = handlers.find((candidate) => candidate.source?.name === "message.sent:agent");
  expect(entry).toBeDefined();
  const stored = Message.parse({
    id: "msg-222222",
    from: { kind: "owner" },
    to: { kind: "agent", id: "rin" },
    task: "task-111111",
    body: { type: "result", text: "bounded stub [artifact]" },
    bodyArtifact: ref,
  });
  const queued: unknown[] = [];
  const ctx = {
    call: async (_action: unknown, input: unknown) => {
      queued.push(input);
      return {};
    },
  } as unknown as HandlerContext;
  await entry!.handler(stored, ctx, recordOf(stored));
  const turn = queued[0] as { kind: string; text: string };
  expect(turn.kind).toBe("fact");
  expect(turn.text).toBe(full.text);
  expect(turn.text).not.toContain("bounded stub");
});
