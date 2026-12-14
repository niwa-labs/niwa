import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { owner, recordId } from "@niwa-labs/core";
import type { Caller } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import { target, type Commit, type ReadContext } from "@niwa-labs/surface/contract";

import { Message } from "../src/envelope.ts";
import { MessageSent } from "../src/records.ts";
import { MESSAGES_MIGRATIONS, MessageStore } from "../src/store.ts";
import { createMessagesSurface, messagesUiModule } from "../src/surface.ts";
import messagesUiBundle from "../src/ui/index.tsx";

function testStore(): { store: MessageStore; client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of MESSAGES_MIGRATIONS) {
    if (migration.sql) sqlite.exec(migration.sql);
  }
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
  return { store: new MessageStore(db), client };
}

function makeAuth(overrides: Partial<ReadContext> = {}): ReadContext {
  return {
    caller: { kind: "host" },
    principal: { kind: "owner", id: "owner" },
    grant: "owner",
    policy: "owner",
    audience: "owner",
    scope: { kind: "global" },
    isOwner: true,
    canCall: () => true,
    canEmit: () => true,
    ...overrides,
  };
}

function bindCaller(caller: Caller) {
  if (caller.kind === "client" && caller.principal.startsWith("agent:")) {
    return { kind: "agent" as const, id: caller.principal.slice("agent:".length) };
  }
  return undefined;
}

describe("messages surface", () => {
  test("snapshot, lookup, keyed affected(), and unread slice clears once replied", () => {
    const { store, client } = testStore();
    const m1 = Message.parse({
      id: "msg-111111",
      from: { kind: "agent", id: "rin" },
      to: owner,
      body: { type: "question", text: "Deploy now?" },
    });
    const m2 = Message.parse({
      id: "msg-222222",
      from: { kind: "agent", id: "ops" },
      to: owner,
      body: { type: "update", text: "Backup finished" },
    });
    store.insert(client, "sent", m1, { id: recordId("r1"), seq: 1 });
    store.insert(client, "sent", m2, { id: recordId("r2"), seq: 2 });

    const { source, slices } = createMessagesSurface({ store, bind: bindCaller });
    const at = { seq: 2, at: 1000 };
    const snap = source.snapshot("default", at);
    expect(snap.rows.map((r) => r.id).sort()).toEqual(["msg-111111", "msg-222222"]);

    const slice = slices[0]!;
    expect(slice.id).toBe("messages.unread");
    const ownerAuth = makeAuth();
    const unreadBefore = snap.rows
      .map((r) => source.visible(ownerAuth, r))
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .filter((r) => slice.select?.(r, { auth: ownerAuth, scope: { kind: "global" }, now: 1000 }) ?? true);
    expect(unreadBefore.map((r) => r.id).sort()).toEqual(["msg-111111", "msg-222222"]);

    const qItem = slice.project(unreadBefore.find((r) => r.id === "msg-111111")!, {
      auth: ownerAuth,
      scope: { kind: "global" },
      now: 1000,
    });
    expect(qItem?.severity).toBe("act");
    expect(qItem?.open).toEqual(target.entity("message", "msg-111111"));

    // Reply from owner to rin invalidates ONLY the reply + rin->owner messages (not ops).
    const reply = Message.parse({
      id: "msg-333333",
      from: owner,
      to: { kind: "agent", id: "rin" },
      body: { type: "answer", text: "Yes" },
    });
    store.insert(client, "sent", reply, { id: recordId("r3"), seq: 3 });
    const replyCommit: Commit = {
      seq: 3,
      at,
      records: [{ type: MessageSent.name, data: reply }],
    };
    const changes = source.affected(replyCommit);
    expect(changes).toEqual([{ kind: "keys", keys: ["msg-333333", "msg-111111"] }]);

    // After lookup, m1 is replied while m2 remains unread.
    const refreshed = source.lookup(["msg-111111", "msg-222222"], { seq: 3, at }).rows;
    expect(refreshed.find((r) => r.id === "msg-111111")?.replied).toBe(true);
    expect(refreshed.find((r) => r.id === "msg-222222")?.replied).toBe(false);

    // Unrelated commit produces [].
    expect(source.affected({ seq: 4, at, records: [{ type: "task.created", data: { id: "task-1" } }] })).toEqual([]);
  });

  test("visible() enforces auth-before-count and publicLine redaction", () => {
    const { store, client } = testStore();
    store.insert(
      client,
      "sent",
      Message.parse({
        id: "msg-aaaaaa",
        from: { kind: "agent", id: "rin" },
        to: owner,
        body: { type: "update", text: "Private payroll numbers" },
      }),
      { id: recordId("r1"), seq: 1 },
    );
    store.insert(
      client,
      "sent",
      Message.parse({
        id: "msg-bbbbbb",
        from: { kind: "agent", id: "ops" },
        to: { kind: "agent", id: "ops" },
        body: { type: "update", text: "Ops internal" },
      }),
      { id: recordId("r2"), seq: 2 },
    );

    const { source } = createMessagesSurface({ store, bind: bindCaller });
    const rows = source.snapshot("default", { seq: 2, at: 1000 }).rows;

    // Unauthorized caller gets 0 rows.
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:stranger" },
      principal: { kind: "agent", id: "stranger" },
      canCall: () => false,
    });
    expect(rows.map((r) => source.visible(unauth, r)).filter(Boolean)).toEqual([]);

    // Bound agent with `message.list` sees ONLY messages involving itself.
    const rinAuth = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:rin" },
      principal: { kind: "agent", id: "rin" },
      canCall: (action) => action === "message.list",
    });
    const visibleRin = rows.map((r) => source.visible(rinAuth, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(visibleRin.map((r) => r.id)).toEqual(["msg-aaaaaa"]);

    // publicLine redacts body preview text.
    const pub = source.visible(makeAuth({ audience: "publicLine" }), rows.find((r) => r.id === "msg-aaaaaa")!)!;
    expect(pub.redacted).toBe(true);
    expect(pub.description).not.toContain("payroll");
  });

  test("UI_MODULE manifest screen IDs match UiModuleBundle exports", () => {
    const mod = messagesUiModule();
    expect(mod.id).toBe("messages");
    expect(messagesUiBundle.id).toBe("messages");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(messagesUiBundle.screens).sort());
    expect(mod.screens.find((s) => s.id === "messages.message")?.owns).toBe("message");
  });
});
