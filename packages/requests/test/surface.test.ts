import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";

import { owner, recordId, seq } from "@niwa-labs/core";
import type { Caller } from "@niwa-labs/core";
import type { PluginDb, PluginDbTransaction } from "@niwa-labs/plugin";
import type { Commit, ReadContext, ResolvedScope } from "@niwa-labs/surface/contract";

import { RequestAnswered, RequestCreated, RequestId } from "../src/records.ts";
import { REQUESTS_MIGRATIONS, RequestStore } from "../src/store.ts";
import { createRequestsSurface, requestDecisionKey, requestsUiModule } from "../src/surface.ts";
import requestsUiBundle from "../src/ui/index.tsx";

function testStore(): { store: RequestStore; client: PluginDb["client"] } {
  const sqlite = new Database(":memory:");
  for (const migration of REQUESTS_MIGRATIONS) {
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
  return { store: new RequestStore(db, () => undefined), client };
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
  if (caller.kind === "client" && caller.principal.startsWith("session:")) {
    const [, harness, id] = caller.principal.split(":");
    if (harness && id) return { kind: "session" as const, harness, id };
  }
  return undefined;
}

describe("requests surface", () => {
  test("snapshot, lookup, keyed affected(), and canonical decisionKey", () => {
    const { store, client } = testStore();
    const now = 1_700_000_000_000;
    store.insertCreated(
      client,
      RequestCreated.schema.parse({
        id: "req-111111",
        to: owner,
        from: { kind: "client", id: "run:run-abc" },
        question: "deploy.confirm",
        input: { kind: "text", title: "Approve production deploy?" },
        deadline: now + 5 * 60_000,
      }),
      { seedRecordId: recordId("r1"), cause: null, seq: 1 },
    );
    store.insertCreated(
      client,
      RequestCreated.schema.parse({
        id: "req-222222",
        to: { kind: "agent", id: "rin" },
        question: "rin.check",
        input: { kind: "text", title: "Review note" },
      }),
      { seedRecordId: recordId("r2"), cause: null, seq: 2 },
    );

    const { source, slices } = createRequestsSurface({ store, bind: bindCaller });
    const at = { seq: 2, at: now };

    const snap = source.snapshot("default", at);
    expect(snap.rows.map((r) => r.id)).toEqual(["req-111111", "req-222222"]);

    // Lookup only reads the requested key and omits closed requests.
    store.markCancelled(client, RequestId.parse("req-222222"));
    const looked = source.lookup(["req-111111", "req-222222"], { seq: 3, at });
    expect(looked.rows.map((r) => r.id)).toEqual(["req-111111"]);

    // Keyed invalidation: unrelated commits produce [], request commits only invalidate affected ids.
    const unrelated: Commit = {
      seq: 4,
      at,
      records: [{ type: "task.created", data: { id: "task-111111" } }],
    };
    expect(source.affected(unrelated)).toEqual([]);

    const answered: Commit = {
      seq: 5,
      at,
      records: [{ type: RequestAnswered.name, data: { id: "req-111111" } }],
    };
    expect(source.affected(answered)).toEqual([{ kind: "keys", keys: ["req-111111"] }]);

    // Slice projection uses canonical decisionKey "request:<id>" and escalates near deadline.
    const openSlice = slices[0]!;
    expect(openSlice.id).toBe("requests.open");
    const safe = source.visible(makeAuth(), snap.rows[0]!)!;
    const item = openSlice.project(safe, {
      auth: makeAuth(),
      scope: { kind: "global" },
      now,
    });
    expect(item?.decisionKey).toBe(requestDecisionKey("req-111111"));
    expect(item?.decisionKey).toBe("request:req-111111");
    expect(item?.severity).toBe("urgent");
    expect(item?.run).toBe("run-abc");
    expect(item?.measures).toEqual([{ kind: "time", at: now + 5 * 60_000, meaning: "due" }]);
    expect(source.nextChangeAt?.(safe, now)).toBe(now + 5 * 60_000);
  });

  test("visible() enforces auth-before-count and publicLine/model redaction", () => {
    const { store, client } = testStore();
    store.insertCreated(
      client,
      RequestCreated.schema.parse({
        id: "req-aaaaaa",
        to: owner,
        from: { kind: "agent", id: "rin" },
        question: "secret.approval",
        input: { kind: "text", title: "Secret approval title" },
        answerPolicy: "owner-only",
      }),
      { seedRecordId: recordId("r1"), cause: null, seq: 1 },
    );
    store.insertCreated(
      client,
      RequestCreated.schema.parse({
        id: "req-bbbbbb",
        to: { kind: "agent", id: "other" },
        from: { kind: "agent", id: "other" },
        question: "other.q",
        input: { kind: "text", title: "Other agent question" },
      }),
      { seedRecordId: recordId("r2"), cause: null, seq: 2 },
    );

    const { source } = createRequestsSurface({ store, bind: bindCaller });
    const rows = source.snapshot("default", { seq: 2, at: 1000 }).rows;

    // Unauthorized caller sees zero rows.
    const unauth = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:stranger" },
      principal: { kind: "agent", id: "stranger" },
      canCall: () => false,
    });
    expect(rows.map((r) => source.visible(unauth, r)).filter(Boolean)).toEqual([]);

    // Sender agent with read grant sees its own owner-only request redacted for `model`, but not `other`'s.
    const senderAuth = makeAuth({
      isOwner: false,
      audience: "model",
      caller: { kind: "client", principal: "agent:rin" },
      principal: { kind: "agent", id: "rin" },
      canCall: (action) => action === "request.open",
    });
    const senderVisible = rows.map((r) => source.visible(senderAuth, r)).filter((r): r is NonNullable<typeof r> => r !== null);
    expect(senderVisible.map((r) => r.id)).toEqual(["req-aaaaaa"]);
    expect(senderVisible[0]!.redacted).toBe(true);
    expect(senderVisible[0]!.title).not.toContain("Secret");

    // Owner on publicLine gets redacted title (no sensitive text leak in status bar).
    const publicOwner = makeAuth({ audience: "publicLine" });
    const publicRow = source.visible(publicOwner, rows[0]!)!;
    expect(publicRow.redacted).toBe(true);
    expect(publicRow.title).not.toContain("Secret");
  });

  test("inScope() filters by run and session scopes", () => {
    const { store, client } = testStore();
    store.insertCreated(
      client,
      RequestCreated.schema.parse({
        id: "req-cccccc",
        to: owner,
        from: { kind: "session", harness: "codex", id: "s-111111" },
        question: "s.q",
        input: { kind: "text", title: "From session" },
      }),
      { seedRecordId: recordId("r1"), cause: null, seq: 1 },
    );
    const { source } = createRequestsSurface({ store, bind: bindCaller });
    const safe = source.visible(makeAuth(), source.snapshot("default", { seq: 1, at: 100 }).rows[0]!)!;

    const matchingSession: ResolvedScope = { kind: "session", session: "s-111111" };
    const otherSession: ResolvedScope = { kind: "session", session: "s-222222" };
    expect(source.inScope?.(matchingSession, safe)).toBe(true);
    expect(source.inScope?.(otherSession, safe)).toBe(false);
  });

  test("UI_MODULE manifest screen IDs match UiModuleBundle exports", () => {
    const mod = requestsUiModule();
    expect(mod.id).toBe("requests");
    expect(requestsUiBundle.id).toBe("requests");
    expect(mod.screens.map((s) => s.id).sort()).toEqual(Object.keys(requestsUiBundle.screens).sort());
    expect(mod.screens.find((s) => s.id === "requests.request")?.owns).toBe("request");
  });
});
